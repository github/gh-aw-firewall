'use strict';

// http-client reads both variables at import time. Only use proxies set by tests.
delete process.env.HTTPS_PROXY;
delete process.env.HTTP_PROXY;
