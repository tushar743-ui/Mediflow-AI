import { ChatGroq } from '@langchain/groq';

export function createChatModel(temperature) {
  const options = { temperature, apiKey: process.env.GROQ_API_KEY, timeout: 20000, maxRetries: 0 };
  const primary = process.env.LLM_MODEL || 'qwen/qwen3.8-27b';
  const fallback = process.env.LLM_FALLBACK_MODEL || 'openai/gpt-oss-20b';
  const model = new ChatGroq({ ...options, model: primary });
  if (primary === fallback) return model;
  const alternate = new ChatGroq({ ...options, model: fallback });
  return {
    async invoke(messages, callOptions) {
      try {
        return await model.invoke(messages, callOptions);
      } catch (error) {
        const unavailable = [404, 429, 502, 503, 504].includes(error.status) || error.code === 'model_decommissioned';
        if (!unavailable) throw error;
        return alternate.invoke(messages, callOptions);
      }
    },
  };
}
