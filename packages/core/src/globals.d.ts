// structuredClone is available in modern browsers and Node.js, but TypeScript
// only declares it in the DOM and WebWorker libraries.
declare function structuredClone<T>(value: T): T
