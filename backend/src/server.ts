import { createApp } from './app.js';
import { config } from './config.js';

const app = createApp();

app.listen(config.port, (error?: Error) => {
  if (error) throw error;
  console.log(`API listening on port ${config.port} (${config.nodeEnv})`);
});
