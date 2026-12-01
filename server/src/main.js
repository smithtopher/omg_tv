// Entry point. Kept tiny so `--version` / `--help` work without starting anything.
import { APP_NAME, VERSION } from './version.js';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  console.log(VERSION);
  process.exit(0);
} else if (args.includes('--help') || args.includes('-h')) {
  console.log(`${APP_NAME} server ${VERSION}

Usage: wtflicks [--version]

Starts the server, then open the setup page it prints (http://<this computer>:32500).
Environment:
  PORT=…            listen on another port
  WTFLICKS_DATA=…   keep settings and caches in this folder instead of the default`);
  process.exit(0);
} else {
  import('./index.js');
}
