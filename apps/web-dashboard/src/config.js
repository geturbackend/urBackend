// frontend/src/config.js
export const API_URL = import.meta.env.VITE_API_URL || 'https://api.urbackend.bitbros.in';
// Keep VITE_PUBLIC_API_URL aligned with the public-api server's PUBLIC_API_URL env var,
// which generates OAuth redirect_uri values. When migrating from https://api.ub.bitbros.in
// to https://api.urbackend.in, update both env vars and re-register callback URLs with OAuth providers.
export const PUBLIC_API_URL = import.meta.env.VITE_PUBLIC_API_URL || 'https://api.urbackend.in';
export const ADMIN_EMAIL = import.meta.env.VITE_ADMIN_EMAIL || '';