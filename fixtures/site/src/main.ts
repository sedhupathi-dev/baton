import { startFixtureSite } from "./index.ts";

const port = Number(process.env.PORT ?? 4600);
const site = await startFixtureSite({ port });
process.stdout.write(`Test site on ${site.url} (sign in as demo / demo123; OTP 123456)\n`);
process.stdout.write(
  `Switch trouble on: curl -X POST ${site.url}/__scenario -H 'content-type: application/json' -d '{"popup":"always"}'\n`,
);
