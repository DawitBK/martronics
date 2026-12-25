export const API_PORT = 3110;
export const WEB_PORT = 3111;
export const CHAPA_PORT = 3112;
// "localhost" and not an address: browsers keep Secure cookies over plain http only there.
export const WEB = `http://localhost:${WEB_PORT}`;
export const API = `http://127.0.0.1:${API_PORT}`;
export const ADMIN = { email: 'admin@e2e.test', password: 'a long browser test passphrase' };
