// A companion that asks the @azure/identity package tedious installs for its tokens, with no option of its own.
import http from 'node:http';
import { DefaultAzureCredential } from '@azure/identity';

const { PORT, API_AUDIENCE, MIRAGE_DATAVERSE_ORIGIN } = process.env;
const credential = new DefaultAzureCredential();
const claims = async (resource) => {
  const { token } = await credential.getToken(`${resource}/.default`);
  const { aud, appid } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  return { token, aud, appid };
};

async function proof() {
  const { token, ...dataverse } = await claims(MIRAGE_DATAVERSE_ORIGIN);
  const answer = await fetch(`${MIRAGE_DATAVERSE_ORIGIN}/api/data/v9.2/WhoAmI`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const { aud, appid } = await claims(API_AUDIENCE);
  return { dataverse, whoAmI: answer.status, api: { aud, appid } };
}

http
  .createServer((request, response) => {
    if (request.url === '/') return response.end('{}');
    return proof().then(
      (value) => response.end(JSON.stringify(value)),
      (error) => response.writeHead(500).end(JSON.stringify({ message: error.message })),
    );
  })
  .listen(Number(PORT), '127.0.0.1');
