export type Action = <T>(
  name: string,
  operation: () => Promise<T>,
  message?: string,
) => Promise<T | undefined>;
