import { setTimeout as delay } from "node:timers/promises";

export class ApiSession {
  private readonly cookies = new Map<string, string>();
  private csrfToken?: string;

  constructor(
    private readonly endpoint: string,
    private readonly requestOrigin: string,
    private readonly apiKey?: string,
  ) {}

  async login(loginEmail?: string, loginPassword?: string): Promise<void> {
    if (this.apiKey) return;
    if (!loginEmail || !loginPassword) throw new Error("Email and password are required without an API key.");
    const response = await this.request<{ csrfToken: string }>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: loginEmail, password: loginPassword, type: "cookie", clientId: "gaia-web" }),
    }, false);
    this.csrfToken = response.csrfToken;
  }

  async request<T = unknown>(pathName: string, init: RequestInit = {}, includeCsrf = true): Promise<T> {
    const response = await this.response(pathName, init, includeCsrf);
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  async response(pathName: string, init: RequestInit = {}, includeCsrf = true): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    headers.set("Origin", this.requestOrigin);
    headers.set("X-GAIA-Client", "gaia-web");
    if (this.apiKey) headers.set("X-API-Key", this.apiKey);
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    if (!this.apiKey && this.cookies.size) headers.set("Cookie", [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "));
    if (!this.apiKey && includeCsrf && method !== "GET" && method !== "HEAD" && this.csrfToken) headers.set("X-GAIA-CSRF", this.csrfToken);

    const response = await fetch(`${this.endpoint}${pathName}`, { ...init, headers });
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(";", 1);
      const separator = pair.indexOf("=");
      if (separator > 0) this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`GAIA API request failed: ${response.status} ${body.slice(0, 500)}`);
    }
    return response;
  }
}

export async function poll<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}
