import PredictiveIntelligenceAgent from '../agents/PredictiveIntelligenceAgent.js';
import pool from '../config/database.js';

try {
  const predictions = await new PredictiveIntelligenceAgent().analyzeAllConsumersForRefills();
  console.log(`Generated ${predictions.length} refill predictions.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
