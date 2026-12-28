export function asyncTestResult<T>(evaluate: () => T): Promise<T> {
  return new Promise<T>((resolve) => {
    resolve(evaluate());
  });
}
