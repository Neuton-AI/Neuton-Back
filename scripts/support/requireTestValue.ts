export function requireTestValue<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) {
    throw new Error('Expected a defined value in the test');
  }
  return value;
}
