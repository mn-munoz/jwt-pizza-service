const express = require('express');
const { authRouter, setAuthUser } = require('./routes/authRouter.js');
const orderRouter = require('./routes/orderRouter.js');
const franchiseRouter = require('./routes/franchiseRouter.js');
const userRouter = require('./routes/userRouter.js');
const version = require('./version.json');
const config = require('./config.js');
const metrics = require('./metrics.js');
const logger = require('./logger.js');
const { StatusCodeError } = require('./endpointHelper.js');

const app = express();
app.use(express.json());
app.use(metrics.requestTracker);
app.use(logger.httpLogger);
app.use(setAuthUser);
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  next();
});

const apiRouter = express.Router();
app.use('/api', apiRouter);
apiRouter.use('/auth', authRouter);
apiRouter.use('/user', userRouter);
apiRouter.use('/order', orderRouter);
apiRouter.use('/franchise', franchiseRouter);

apiRouter.use('/docs', (req, res) => {
  res.json({
    version: version.version,
    endpoints: [...authRouter.docs, ...userRouter.docs, ...orderRouter.docs, ...franchiseRouter.docs],
    config: { factory: config.factory.url, db: config.db.connection.host },
  });
});

app.get('/', (req, res) => {
  res.json({
    message: 'welcome to JWT Pizza',
    version: version.version,
  });
});

app.use('*', (req, res) => {
  res.status(404).json({
    message: 'unknown endpoint',
  });
});

// Default error handler for all exceptions and errors.
// The full error (with stack) goes only to the log. The client sees a message only when
// we wrote it on purpose (StatusCodeError) or it is a safe client error (e.g. bad JSON).
// Anything else, such as MySQL or fetch errors, could reveal internals, so it gets a generic 500.
app.use((err, req, res, next) => {
  logger.unhandledErrorLogger(err);
  const statusCode = err.statusCode ?? err.status ?? 500;
  const safeToShow = err instanceof StatusCodeError || (err.expose && statusCode < 500);
  res.status(statusCode).json({ message: safeToShow ? err.message : 'internal server error' });
  next();
});

module.exports = app;
