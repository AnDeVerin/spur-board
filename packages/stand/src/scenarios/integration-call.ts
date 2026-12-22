/** An answer of the integration listener, a refusal included. */
export interface IntegrationAnswer {
  status: number;
  body: { code?: string; value?: unknown };
}

/** `POST /v1/ops/<id>` on the integration listener at `url` with `bearer` and no other identity. */
export async function callIntegration(
  url: string | undefined,
  bearer: string,
  id: string,
  input: object,
  signal: AbortSignal,
): Promise<IntegrationAnswer> {
  if (url === undefined) throw new Error('The integration listener is not bound.');
  const response = await fetch(`${url}/v1/ops/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ input }),
    signal,
  });
  return { status: response.status, body: (await response.json()) as IntegrationAnswer['body'] };
}
