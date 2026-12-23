declare module '*.css';

declare module '*.sql?raw' {
  const sql: string;
  export default sql;
}

// Void generates .void/env.d.ts from env.ts when one exists. This project has
// no env.ts, so declare the custom Worker binding here to keep `c.env` casts to
// the app Env type checked (CloudBindings carries the same property).
interface VoidGeneratedEnvBindings {
  ATTACHMENTS: R2Bucket;
}
