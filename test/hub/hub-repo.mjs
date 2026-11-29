import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const checkout = process.env.AGENT_HUB_REPO ?? fileURLToPath(new URL('../../../trac-hub/', import.meta.url));
const repoUrl = pathToFileURL(resolve(checkout) + '/');

export const importHub = path => import(new URL(path, repoUrl));
