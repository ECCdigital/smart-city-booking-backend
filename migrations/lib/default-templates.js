const fs = require("fs");
const path = require("path");

/**
 * Fixed copies of default PDF templates, kept in `migrations/lib/templates/`
 * for the migrations that bring a tenant's unchanged copy of a default up to
 * a newer one. A migration reads only these, never the default under `src/`:
 * it then does the same on every run, also after the default changes again,
 * and its `down` finds what its `up` wrote.
 *
 * @param {string} file The file name in `migrations/lib/templates/`
 * @returns {string} The template as written
 */
const readDefaultTemplate = (file) =>
  fs.readFileSync(path.join(__dirname, "templates", file), "utf8");

module.exports = { readDefaultTemplate };
