export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_CLIENT_ID: string;
  OAUTH_CLIENT_SECRET: string;
  OAUTH_REDIRECT_URIS?: string;
  MYWHOOSH_USERNAME?: string;
  MYWHOOSH_PASSWORD?: string;
  TP_AUTH_COOKIE?: string;
  TP_USERNAME?: string;
  TP_PASSWORD?: string;
}
