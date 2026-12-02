// The tests run on Node; only this much of its API is used, so @types/node isn't needed.
declare module "node:fs" {
  export function readFileSync(path: URL): Uint8Array;
}
