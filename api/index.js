'use strict';

// Vercel runs files in api/ as serverless functions instead of a long-running `npm start`.
// Each request goes to the same handler that server.js uses locally.
const { createServer } = require('../server');

const server = createServer();

module.exports = (req, res) => {
  server.emit('request', req, res);
};
