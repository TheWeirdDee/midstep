import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/open.ts';
import { systemClock } from '../domain/core.ts';
import { makeLocalLink } from './auth.ts';

/** Prints a link that signs the person at this computer in once. It works for five minutes and only on loopback. */
const config = loadConfig(process.env);
if (!config.localLogin) {
  console.error('Local sign-in is off. Set MIDSTEP_LOCAL_LOGIN=true for the controller and for this command.');
  process.exit(1);
}
const db = openDatabase(config.database);
console.log(makeLocalLink(db, systemClock, config));
db.close();
