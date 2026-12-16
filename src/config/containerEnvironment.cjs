// Search credential names from the 2026.9.8 provider manifests. A second key
// makes automatic selection uncertain. Only the names are used by the probe.
const searchKeyNames = [
  'BRAVE_API_KEY', 'EXA_API_KEY', 'FIRECRAWL_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'KIMI_API_KEY',
  'MINIMAX_API_KEY', 'MOONSHOT_API_KEY', 'PERPLEXITY_API_KEY', 'TAVILY_API_KEY', 'XAI_API_KEY',
];

// This catalogue is shipped with the probe and read inside its container.
function containerEnvironment(env = process.env) {
  return { home: env.HOME, agentPath: env.HB_CAPABILITY_TOOL_PATH, keys: searchKeyNames.filter(key => env[key]),
    heldHash: require('node:crypto').createHash('sha256').update(env.BRAVE_API_KEY || '').digest('hex') };
}
module.exports = { searchKeyNames, containerEnvironment };
