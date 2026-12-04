import { describe, it, expect } from 'vitest';

export function greeting(name: string): string {
  return `Hello, ${name}!`;
}

describe('greeting', () => {
  it('greets by name', () => {
    expect(greeting('React')).toBe('Hello, React!');
  });
});
