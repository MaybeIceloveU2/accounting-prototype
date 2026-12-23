import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";

/** Sends a request to the site through its socket, so the site needs no port that other programs can reach. */
export async function overSocket(socketPath: string, request: Request): Promise<Response> {
  const { host, pathname, search } = new URL(request.url);
  const headers: Record<string, string> = { ...Object.fromEntries(request.headers), host };
  // Nothing here unpacks a compressed answer.
  delete headers["accept-encoding"];
  const body = request.body && Buffer.from(await request.arrayBuffer());
  if (body) headers["content-length"] = String(body.length);
  return new Promise((resolve, reject) => {
    const sent = httpRequest({ socketPath, path: pathname + search, method: request.method, headers }, (answer) => {
      const status = answer.statusCode!;
      const received = new Headers();
      for (const [name, values] of Object.entries(answer.headersDistinct)) for (const value of values!) received.append(name, value);
      const isEmpty = status === 204 || status === 304;
      if (isEmpty) answer.resume();
      resolve(new Response(isEmpty ? null : Readable.toWeb(answer) as ReadableStream<Uint8Array> as BodyInit, { status, headers: received }));
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

type Send = (request: Request) => Promise<Response>;

/** Electron keeps no cookies for an address like app://. These last until the app closes, and no page can read them. */
export function withCookies(send: Send): Send {
  const jar = new Map<string, string>();
  return async (request) => {
    const headers = new Headers(request.headers);
    if (jar.size) headers.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
    const answer = await send(new Request(request, { headers }));
    for (const cookie of answer.headers.getSetCookie()) {
      const [, name, value, options] = /^([^=]+)=([^;]*)(.*)$/.exec(cookie)!;
      if (/expires=Thu, 01 Jan 1970|max-age=0/i.test(options!)) jar.delete(name!);
      else jar.set(name!, value!);
    }
    answer.headers.delete("set-cookie");
    return answer;
  };
}
