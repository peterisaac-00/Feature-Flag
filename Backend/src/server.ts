import { ConfigValidationError } from "./config.ts";
import { startApiServer } from "./server-runtime.ts";

async function main(): Promise<void> {
  try {
    await startApiServer(process.env);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      process.stderr.write(`${error.message}\n`);
    } else if (error instanceof Error) {
      process.stderr.write(`Server failed to start: ${error.message}\n`);
    } else {
      process.stderr.write("Server failed to start.\n");
    }
    process.exitCode = 1;
  }
}

await main();
