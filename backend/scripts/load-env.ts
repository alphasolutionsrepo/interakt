// Loads backend/.env before anything else in a script, without dotenv's log line
import { config } from 'dotenv';

config({ quiet: true });
