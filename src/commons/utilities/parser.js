class Parser {
  static toBool(val) {
    if (typeof val === "boolean") return val;
    if (typeof val === "number") return val !== 0;
    if (typeof val !== "string") return false;

    switch (val.toLowerCase().trim()) {
      case "true":
      case "1":
      case "yes":
        return true;
      default:
        return false;
    }
  }

  /**
   * The values of a query parameter that carries a list, comma-separated
   * (`ids=a,b`) or repeated (`ids=a&ids=b`), trimmed and without empty ones.
   *
   * @param {string|string[]|undefined} val - The parameter as Express reads it
   * @returns {string[]} The values, none for a missing parameter
   */
  static toList(val) {
    return []
      .concat(val ?? [])
      .flatMap((part) => String(part).split(","))
      .map((part) => part.trim())
      .filter(Boolean);
  }
}

module.exports = Parser;
