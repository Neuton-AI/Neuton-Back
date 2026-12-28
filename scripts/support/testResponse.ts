export function readTestResponseField(
  body: unknown,
  ...path: (string | number)[]
): unknown {
  let value = body;
  for (const key of path) {
    if (typeof value !== 'object' || value === null) {
      throw new TypeError(`Expected an object before response field ${key}`);
    }
    value = Object.getOwnPropertyDescriptor(value, key)?.value;
  }
  return value;
}
