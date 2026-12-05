import { afterEach, describe, expect, it } from "vitest";
import { corsFailed, markCorsFailed, onCorsFailed, probeCors, resetCorsForTests } from "./media";

/** A fetch that answers per mode: true = a response, false = a network error. */
const fetchBy = (cors: boolean, noCors: boolean) => {
  const modes: string[] = [];
  const fn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    modes.push(String(init?.mode));
    if ((init?.mode === "cors" && cors) || (init?.mode === "no-cors" && noCors)) return new Response("x");
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  return { fn, modes };
};

afterEach(() => resetCorsForTests());

describe("probeCors (docs/05 §8.4 CORS)", () => {
  it("says ok when a CORS read succeeds (one request)", async () => {
    const f = fetchBy(true, true);
    expect(await probeCors("http://x/p.mp4", f.fn)).toBe("ok");
    expect(f.modes).toEqual(["cors"]);
  });

  it("says cors when only an opaque (no-cors) read works: the server sends no ACAO", async () => {
    const f = fetchBy(false, true);
    expect(await probeCors("http://x/p.mp4", f.fn)).toBe("cors");
    expect(f.modes).toEqual(["cors", "no-cors"]);
  });

  it("says unknown when the server is not reachable at all (no switch)", async () => {
    expect(await probeCors("http://x/p.mp4", fetchBy(false, false).fn)).toBe("unknown");
  });
});

describe("the session's CORS switch", () => {
  it("switches once, tells every listener once, and stays switched", () => {
    let calls = 0;
    const off = onCorsFailed(() => calls++);
    expect(corsFailed()).toBe(false);
    markCorsFailed();
    markCorsFailed();
    expect(corsFailed()).toBe(true);
    expect(calls).toBe(1);
    off();
  });
});
