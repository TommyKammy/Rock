export const MOCK_IDP_URL = (process.env.MOCKIDP_URL || 'http://127.0.0.1:7070').replace(/\/+$/, '');

export async function mockApi(method: string, path: string, body?: unknown, allowStatus: number[] = []): Promise<{ status: number; body: any; text: string }> {
  const res = await fetch(MOCK_IDP_URL + path, {
    method,
    headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (!res.ok && !allowStatus.includes(res.status)) throw new Error('mock-idp ' + method + ' ' + path + ' -> HTTP ' + res.status + ': ' + text.slice(0, 500));
  return { status: res.status, body: parsed, text };
}

export async function mockIdpReady(): Promise<void> {
  try {
    const r = await fetch(MOCK_IDP_URL + '/api/info', { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
  } catch (e) {
    throw new Error('mock-idp is not reachable at ' + MOCK_IDP_URL + ' (start rock-mock-idp on 127.0.0.1:7070): ' + (e as Error).message);
  }
}

export type MockTenant = { id: string; name: string; provider: string; domain: string; users: any[]; groups: any[]; apps: any[] };

export async function createMockTenant(provider: 'okta' | 'entra', prefix: string): Promise<MockTenant> {
  const suffix = prefix + '-' + Math.random().toString(36).slice(2, 10);
  const domain = suffix + '.example';
  const res = await mockApi('POST', '/api/tenants', { id: suffix, name: 'Rock test ' + suffix, provider, domain, seed: true });
  if (res.status !== 201) throw new Error('create tenant failed: ' + res.text);
  return res.body as MockTenant;
}

export async function deleteMockTenant(id: string): Promise<void> {
  await mockApi('DELETE', '/api/tenants/' + encodeURIComponent(id), undefined, [404]);
}

export async function createOidcApp(tenantId: string, redirectUri: string, name = 'Rock OIDC test app'): Promise<any> {
  const res = await mockApi('POST', '/api/tenants/' + tenantId + '/apps', { name, type: 'oidc', redirectUris: [redirectUri], groupsClaim: true });
  if (res.status !== 200) throw new Error('create OIDC app failed: ' + res.text);
  return res.body;
}

export async function createSamlApp(tenantId: string, entityId: string, acsUrl: string, name = 'Rock SAML test app'): Promise<any> {
  const res = await mockApi('POST', '/api/tenants/' + tenantId + '/apps', { name, type: 'saml', entityId, acsUrl });
  if (res.status !== 200) throw new Error('create SAML app failed: ' + res.text);
  return res.body;
}

export async function getEndpoints(tenantId: string): Promise<any> {
  return (await mockApi('GET', '/api/tenants/' + tenantId + '/endpoints')).body;
}

export async function setSimulations(tenantId: string, sims: Record<string, unknown>): Promise<any> {
  return (await mockApi('PATCH', '/api/tenants/' + tenantId + '/simulations', sims)).body;
}

export async function resetSimulations(tenantId: string): Promise<void> {
  await mockApi('DELETE', '/api/tenants/' + tenantId + '/simulations');
}

export async function getSimulations(tenantId: string): Promise<any> {
  return (await mockApi('GET', '/api/tenants/' + tenantId + '/simulations')).body;
}

export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

export function hiddenInput(html: string, name: string): string | undefined {
  const m = html.match(new RegExp('name="' + name + '"\\s+value="([^"]*)"'));
  return m ? decodeHtmlEntities(m[1]) : undefined;
}
