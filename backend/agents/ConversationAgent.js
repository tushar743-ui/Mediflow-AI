import { AgentTracer } from '../config/langfuse.js';
import { createChatModel } from '../config/chat-model.js';

/**
 * Conversation Agent - Front-Facing AI
 * Handles messy, real human text and voice
 * Extracts intent and entities from natural language
 */
export class ConversationAgent {
  constructor() {
    this.model = createChatModel(0.3);
  }

  /**
   * Extract structured intent from user message
   */
  async extractIntent(userMessage, conversationHistory = [], sessionId) {
    // Ensure conversationHistory is an array
    if (!Array.isArray(conversationHistory)) {
      conversationHistory = [];
    }

    const historyContext = conversationHistory
      .slice(-5)
      .map(m => `${m.role}: ${m.content}`)
      .join('\n');

//     const systemPrompt = `You are a pharmacy AI assistant. Extract the user's intent from their message.

// Context from previous messages:
// ${historyContext}

// Analyze the message and return JSON with:
// {
//   "intent": "order" | "refill" | "question" | "complaint" | "greeting" | "clarification",
//   "medicines": [
//     {
//       "name": "medicine name",
//       "quantity": number (if specified),
//       "dosage_frequency": "how often" (if specified),
//       "confidence": 0.0-1.0
//     }
//   ],
//   "user_concern": "brief summary if complaint/question",
//   "clarification_needed": ["list of missing info"],
//   "next_action": "what to do next"
// }

// IMPORTANT: 
// - Extract ALL medicines mentioned in the message
// - If user says "and", "also", "plus", they want multiple medicines
// - Examples:
//   * "I need Aspirin and Paracetamol" → 2 medicines
//   * "Order Metformin 30 tablets and Amlodipine 60 tablets" → 2 medicines
//   * "Refill my BP meds and diabetes medication" → 2 medicines (but need clarification on names)
// - Default quantity is 30 if not specified`;









const systemPrompt = `You are a pharmacy AI assistant. Extract the user's intent from their message.

Context from previous messages:
${historyContext}

Analyze the message and return JSON with:
{
  "intent": "order" | "refill" | "question" | "complaint" | "greeting" | "clarification",
  "medicines": [
    {
      "name": "medicine name",
      "quantity": number | null,
      "dosage_frequency": "how often" (if specified),
      "confidence": 0.0-1.0
    }
  ],
  "user_concern": "brief summary if complaint/question",
  "clarification_needed": ["list of missing info"],
  "next_action": "what to do next"
}

IMPORTANT: 
- Extract ALL medicines mentioned in the message
- If user says "and", "also", "plus", they want multiple medicines
- Examples:
  * "I need Aspirin and Paracetamol" → 2 medicines
  * "Order Metformin 30 tablets and Amlodipine 60 tablets" → 2 medicines
  * "Refill my BP meds and diabetes medication" → 2 medicines (but need clarification on names)
- Keep each requested medicine name, spelling, strength and form as the user said it. The inventory lookup handles spelling corrections.
- Do NOT assume a quantity.
- If quantity isn’t explicitly mentioned:
  * set "quantity": null
  * add "quantity" to "clarification_needed"
  * set "next_action": "ask_quantity"
- Return ONLY valid JSON.`;

















    try {
      const response = await this.model.invoke([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage }
      ]);

      let content = response.content.trim();
      content = content.replace(/```json\n?/g, '').replace(/```\n?/g, '');
      
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        return {
          intent: 'question',
          medicines: [],
          clarification_needed: [],
          user_concern: userMessage,
          next_action: 'respond conversationally'
        };
      }

      const parsed = JSON.parse(jsonMatch[0]);
      
      // Ensure medicines is always an array
      if (!Array.isArray(parsed.medicines)) {
        parsed.medicines = [];
      }

      return parsed;
    } catch (error) {
      console.error('Error extracting intent:', error);
      return {
        intent: 'question',
        medicines: [],
        clarification_needed: [],
        user_concern: userMessage,
        next_action: 'respond conversationally'
      };
    }
  }

  /**
   * Generate conversational response
   */
  async generateResponse(context, sessionId) {
    const tracer = new AgentTracer(sessionId, 'conversation');
    tracer.startTrace('generate_response');

    const systemPrompt = `You are a friendly, helpful pharmacy assistant. 
You help customers order medications, answer questions, and provide helpful information.

Guidelines:
- Be warm and conversational
- Never provide medical advice - always recommend consulting a doctor
- Ask clarifying questions when needed
- Confirm orders clearly before proceeding
- Explain safety rules politely if an order cannot be fulfilled

Keep responses concise and natural.`;

    try {
      const response = await this.model.invoke([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(context) }
      ]);

      const responseText = response.content;
      
      tracer.logDecision(
        'Generated response',
        'Created user-friendly message',
        { context, response: responseText }
      );

      await tracer.end({ response: responseText });
      return responseText;

    } catch (error) {
      console.error('Error generating response:', error);
      await tracer.end({ error: error.message }, { status: 'error' });
      throw error;
    }
  }
}

export default ConversationAgent;