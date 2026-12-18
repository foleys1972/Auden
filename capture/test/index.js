process.env.NODE_ENV = 'test';

require('./parser');
require('./docker_start');
require('./call_tests');
require('./docker_stop');
