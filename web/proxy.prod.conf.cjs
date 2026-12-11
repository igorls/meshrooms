const PROD_ORIGIN = 'https://meshrooms.ai';

const prodHeaders = {
  origin: PROD_ORIGIN,
  'sec-fetch-site': 'same-origin',
};

const prodProxy = (ws = false) => ({
  target: PROD_ORIGIN,
  secure: true,
  changeOrigin: true,
  ws,
  headers: prodHeaders,
});

module.exports = {
  '/artifact-frame': prodProxy(false),
  '/agent': prodProxy(false),
  '/api/lobby': prodProxy(false),
  '/api/account': prodProxy(false),
  '/api/relay/v1': prodProxy(true),
  '/api/control/v1': prodProxy(true),
  '/api/node': {
    target: 'http://127.0.0.1:4318',
    secure: false,
    changeOrigin: false,
  },
};
