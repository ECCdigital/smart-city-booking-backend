/**
 * Lets a frontend on another origin call the API from the browser (the Admin
 * UI in direct mode, without the BFF) and answers its preflight. The browser
 * blocks a PUT, PATCH or DELETE that the allowed methods do not name.
 */
function cors(req, res, next) {
  res.header("Access-Control-Allow-Credentials", true);
  res.header("Access-Control-Allow-Origin", req.headers.origin);
  res.header(
    "Access-Control-Allow-Methods",
    "GET,PUT,POST,PATCH,DELETE,OPTIONS",
  );
  res.header(
    "Access-Control-Allow-Headers",
    "X-Requested-With, X-HTTP-Method-Override, Content-Type, Accept, Authorization",
  );
  if ("OPTIONS" === req.method) {
    res.sendStatus(200);
  } else {
    next();
  }
}

module.exports = { cors };
