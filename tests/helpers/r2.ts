type StoredObject = { bytes: Uint8Array; contentType?: string };

/**
 * In-memory R2Bucket for tests. Only the operations the attachment code uses
 * are implemented; ranges return the sliced body like the real binding.
 */
export function fakeR2() {
  const objects = new Map<string, StoredObject>();
  const state: { failDelete: boolean; failDeleteFrom: number | null; deleteCalls: number } = {
    failDelete: false,
    failDeleteFrom: null,
    deleteCalls: 0,
  };

  const bucket = {
    async put(
      key: string,
      value: Uint8Array | ArrayBuffer | string,
      options?: { httpMetadata?: { contentType?: string } },
    ) {
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : new Uint8Array(value);
      objects.set(key, {
        bytes: new Uint8Array(bytes),
        contentType: options?.httpMetadata?.contentType,
      });
      return { key, size: bytes.byteLength };
    },
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const object = objects.get(key);
      if (!object) return null;
      const offset = options?.range?.offset ?? 0;
      const length = options?.range?.length ?? object.bytes.byteLength - offset;
      const body = object.bytes.slice(offset, offset + length);
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
        size: object.bytes.byteLength,
        range: options?.range,
        httpMetadata: { contentType: object.contentType },
      };
    },
    async delete(key: string) {
      state.deleteCalls += 1;
      if (
        state.failDelete ||
        (state.failDeleteFrom !== null && state.deleteCalls >= state.failDeleteFrom)
      ) {
        throw new Error('R2 unavailable');
      }
      objects.delete(key);
    },
    async list(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? '';
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      return { objects: keys.map((key) => ({ key })), truncated: false };
    },
  };

  return { bucket: bucket as unknown as R2Bucket, objects, state };
}
