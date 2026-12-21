/**
 * The domain event adapter of the booking lifecycle seam: announces what a
 * transition did to a booking (glossary "Fachereignis"). The publisher
 * never fails its caller; here an announcement that was not recorded is an
 * error, so the pipeline records it at the transition like any other
 * notify effect.
 */

const { publish } = require("../../domain-event/domain-event-publisher");

const domainEvents = {
  /**
   * @param {Object} event The announcement, as `publish` takes it
   * @returns {Promise<Object>} The recorded announcement
   * @throws {Error} Where it could not be recorded
   */
  async publish(event) {
    const recorded = await publish(event);
    if (!recorded) {
      throw new Error(`domain event ${event.type} was not recorded`);
    }
    return recorded;
  },
};

module.exports = domainEvents;
