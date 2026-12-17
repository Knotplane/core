import { verifyBundles } from "./bundled-extensions.mjs";

const lock = await verifyBundles();
process.stdout.write(`Verified ${Object.keys(lock.extensions).length} bundled extension(s).\n`);
