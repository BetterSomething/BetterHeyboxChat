'use strict';

// Match an object property, not a suffix of a different identifier.
module.exports = function normalizeEnv(content) {
  return content.replace(
    /((?:^|[^a-zA-Z0-9_$"'])(?:ELECTRON_ENV|"ELECTRON_ENV"|'ELECTRON_ENV')[ \t\r\n\f\v]*:[ \t\r\n\f\v]*)(["'])local\2/g,
    '$1$2prod$2',
  );
};
