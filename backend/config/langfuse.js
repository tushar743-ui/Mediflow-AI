import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import 'dotenv/config';

const processors = [];
if (process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY) {
  processors.push(new LangfuseSpanProcessor({
    publicKey: process.env.LANGFUSE_PUBLIC_KEY,
    secretKey: process.env.LANGFUSE_SECRET_KEY,
    baseUrl: process.env.LANGFUSE_HOST || process.env.LANGFUSE_BASE_URL || 'https://cloud.langfuse.com',
    shouldExportSpan: ({ otelSpan }) => otelSpan.instrumentationScope.name === 'pharmacy-ai',
  }));
}

export const langfuse = new BasicTracerProvider({ spanProcessors: processors });
const telemetry = langfuse.getTracer('pharmacy-ai');

function setData(span, field, value) {
  if (value !== undefined) span.setAttribute(field, typeof value === 'string' ? value : JSON.stringify(value));
}

function setMetadata(span, metadata) {
  for (const [key, value] of Object.entries(metadata)) {
    setData(span, 'langfuse.observation.metadata.' + key, value);
  }
}

export class AgentTracer {
  constructor(sessionId, agentType) {
    this.sessionId = sessionId;
    this.agentType = agentType;
  }

  startTrace(name, metadata = {}) {
    this.name = name;
    this.root = telemetry.startSpan(name, { attributes: this.attributes('agent') }, ROOT_CONTEXT);
    setMetadata(this.root, metadata);
    return { id: this.root.spanContext().traceId };
  }

  attributes(type) {
    return {
      'session.id': this.sessionId,
      'langfuse.trace.name': this.name,
      'langfuse.observation.type': type,
      'langfuse.observation.metadata.agentType': this.agentType,
    };
  }

  observation(name, type, input, metadata = {}, model) {
    if (!this.root) throw new Error('Start the trace before recording observations');
    const span = telemetry.startSpan(name, { attributes: this.attributes(type) }, trace.setSpan(ROOT_CONTEXT, this.root));
    setData(span, 'langfuse.observation.input', input);
    setData(span, 'langfuse.observation.model.name', model);
    setMetadata(span, metadata);
    return {
      end: ({ output } = {}) => {
        setData(span, 'langfuse.observation.output', output);
        span.end();
      },
    };
  }

  addSpan(name, input, metadata) {
    return this.observation(name, 'span', input, metadata);
  }

  addGeneration(name, input, model, metadata) {
    return this.observation(name, 'generation', input, metadata, model);
  }

  logDecision(decision, reasoning, metadata) {
    this.observation('agent_decision', 'event', { decision, reasoning }, metadata).end();
  }

  logToolCall(toolName, input, output, metadata) {
    this.observation('tool_call', 'tool', { toolName, input }, metadata).end({ output });
  }

  async end(output, metadata = {}) {
    if (!this.root) return;
    setData(this.root, 'langfuse.observation.output', output);
    setMetadata(this.root, metadata);
    this.root.end();
    this.root = null;
    try {
      await langfuse.forceFlush();
    } catch (error) {
      console.warn('Trace export delayed:', error.message);
    }
  }
}

export async function traceAgentExecution(sessionId, agentType, actionName, execution) {
  const tracer = new AgentTracer(sessionId, agentType);
  tracer.startTrace(actionName);
  try {
    const result = await execution(tracer);
    await tracer.end(result);
    return result;
  } catch (error) {
    await tracer.end({ error: error.message }, { status: 'error' });
    throw error;
  }
}

export default langfuse;
