const CouponManager = require("../../../../commons/data-managers/coupon-manager");
const TenantManager = require("../../../../commons/data-managers/tenant-manager");
const {
  COUPON_REASONS,
} = require("../../../../commons/services/coupon/coupon-reasons");
const { CouponError } = require("../../../../errors/CouponError");
const createComponentLogger = require("../../../../middleware/logger");
const { scopeOf } = require("../../../../commons/services/authorization");

const logger = createComponentLogger("coupon.controller.v2.js");

class CouponControllerV2 {
  /**
   * Public coupon fields for checkout / validation responses (no internal data).
   */
  static _publicCouponFields(coupon) {
    return {
      id: coupon.id,
      description: coupon.description ?? "",
      discount:
        coupon.discount != null && coupon.discount !== undefined
          ? Number(coupon.discount)
          : 0,
      type: coupon.type,
    };
  }

  /**
   * Mirrors {@link Coupon#isValid} failure cases for a specific reason code.
   */
  static _resolveInvalidReason(coupon) {
    const today = new Date();

    const maxOk =
      coupon.maxAmount === null ||
      coupon.maxAmount === undefined ||
      coupon.maxAmount > coupon.usedAmount;
    if (!maxOk) {
      return {
        reason: COUPON_REASONS.MAX_REDEMPTIONS_REACHED,
        params: {
          maxAmount: Number(coupon.maxAmount),
          usedAmount: Number(coupon.usedAmount),
        },
      };
    }

    if (coupon.validFrom && coupon.validFrom > today) {
      return {
        reason: COUPON_REASONS.NOT_YET_VALID,
        params: { validFrom: coupon.validFrom },
      };
    }

    if (coupon.validTo && coupon.validTo < today) {
      return {
        reason: COUPON_REASONS.EXPIRED,
        params: { validTo: coupon.validTo },
      };
    }

    return { reason: COUPON_REASONS.UNAVAILABLE, params: {} };
  }

  /**
   * Validate a coupon for a tenant. Always responds with HTTP 200;
   * {@link CouponError} cases are returned as JSON with success: false.
   */
  static async validateCoupon(req, res) {
    const tenantId = req.params.tenant;
    const couponId = req.params.id;

    /**
     * The refusal as `coupon.validate`, the one line of a validation: a
     * coupon that cannot be loaded is `failed` on error, every other
     * refusal `rejected` with its reason. A valid coupon writes nothing.
     */
    const logRefusal = (couponError, err) => {
      const failed = couponError.reason === COUPON_REASONS.INTERNAL_ERROR;
      logger[failed ? "error" : "info"](
        {
          logEvent: "coupon.validate",
          tenantId,
          couponCode: couponId,
          result: failed ? "failed" : "rejected",
          reason: failed ? undefined : couponError.reason,
          err,
        },
        `Coupon check: ${failed ? "failed" : "rejected"}`,
      );
    };
    const fail = (couponError, err) => {
      logRefusal(couponError, err);
      return res.status(200).json(couponError.toJSON());
    };

    if (!couponId) {
      return fail(
        new CouponError({
          reason: COUPON_REASONS.MISSING_PARAMETERS,
          statusCode: 400,
          params: { missing: { id: true } },
        }),
      );
    }

    let coupon;
    try {
      // The validation asks as the public (`coupon.lookup`): a tenant
      // without a public projection has no coupons (ADR 0003) - the
      // public's 404, naming no reason.
      if (!(await TenantManager.getTenant(tenantId, scopeOf(req)))) {
        const notFound = new CouponError({
          reason: COUPON_REASONS.NOT_FOUND,
          statusCode: 404,
          params: { couponId },
        });
        logRefusal(notFound);
        return res.status(404).json(notFound.toJSON());
      }
      coupon = await CouponManager.getCoupon(couponId, tenantId, scopeOf(req));
    } catch (err) {
      return fail(
        new CouponError({
          reason: COUPON_REASONS.INTERNAL_ERROR,
          statusCode: 500,
          params: {},
        }),
        err,
      );
    }

    if (!coupon) {
      return fail(
        new CouponError({
          reason: COUPON_REASONS.NOT_FOUND,
          statusCode: 404,
          params: { couponId },
        }),
      );
    }

    if (!coupon.isValid()) {
      const { reason, params } =
        CouponControllerV2._resolveInvalidReason(coupon);
      return fail(
        new CouponError({
          reason,
          statusCode: 400,
          params: { couponId, ...params },
        }),
      );
    }

    return res.status(200).json({
      success: true,
      data: CouponControllerV2._publicCouponFields(coupon),
    });
  }
}

module.exports = CouponControllerV2;
