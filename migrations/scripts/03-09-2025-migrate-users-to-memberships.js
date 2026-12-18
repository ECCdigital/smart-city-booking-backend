const createComponentLogger = require("../../src/middleware/logger");
const { personHash } = require("../../src/middleware/log-hash");

const logger = createComponentLogger("03-09-2025-migrate-users-to-memberships");

module.exports = {
  name: "03-09-2025-migrate-users-to-memberships",

  up: async function (mongoose) {
    logger.info("Starting migration of users to memberships...");

    // Get Tenant model
    const Tenant = mongoose.model("Tenant");
    const MembershipModel = mongoose.model("Membership");

    // Get all tenants
    const tenants = await Tenant.find({}).lean();
    logger.info(`Found ${tenants.length} tenants to process`);

    let totalUsers = 0;
    let migratedUsers = 0;
    let skippedUsers = 0;
    let totalOwners = 0;
    let migratedOwners = 0;
    let updatedOwners = 0;

    // Process each tenant
    for (const tenant of tenants) {
      logger.info({ tenantId: tenant.id }, "Processing tenant");

      // Process regular users if they exist
      if (tenant.users && tenant.users.length > 0) {
        totalUsers += tenant.users.length;
        logger.info(
          { tenantId: tenant.id },
          `Found ${tenant.users.length} users to migrate`,
        );

        // Process each user in the tenant
        for (const user of tenant.users) {
          try {
            // Check if membership already exists
            const existingMembership = await MembershipModel.findOne({
              tenantId: tenant.id,
              userId: user.userId,
            });

            if (existingMembership) {
              logger.info(
                { tenantId: tenant.id, userHash: personHash(user.userId) },
                "Membership already exists, skipping",
              );
              skippedUsers++;
              continue;
            }

            // Create new membership
            const membership = new MembershipModel({
              tenantId: tenant.id,
              userId: user.userId,
              roles: user.roles || [],
              status: "active", // Assuming existing users are active
              source: "invite", // Assuming all existing users were invited
            });

            await membership.save();
            migratedUsers++;
            logger.info(
              { tenantId: tenant.id, userHash: personHash(user.userId) },
              "Created membership",
            );
          } catch (error) {
            logger.error(
              {
                err: error,
                tenantId: tenant.id,
                userHash: personHash(user.userId),
              },
              "Error migrating user",
            );
          }
        }
      } else {
        logger.info({ tenantId: tenant.id }, "No regular users found");
      }

      // Process owner user IDs
      if (tenant.ownerUserIds && tenant.ownerUserIds.length > 0) {
        totalOwners += tenant.ownerUserIds.length;
        logger.info(
          { tenantId: tenant.id },
          `Found ${tenant.ownerUserIds.length} owner users to process`,
        );

        for (const ownerId of tenant.ownerUserIds) {
          try {
            // Check if membership already exists
            const existingMembership = await MembershipModel.findOne({
              tenantId: tenant.id,
              userId: ownerId,
            });

            if (existingMembership) {
              // Update the existing membership to set owner to true
              if (!existingMembership.owner) {
                await MembershipModel.updateOne(
                  { _id: existingMembership._id },
                  { $set: { owner: true } },
                );
                updatedOwners++;
                logger.info(
                  { tenantId: tenant.id, userHash: personHash(ownerId) },
                  "Updated existing membership for owner",
                );
              } else {
                logger.info(
                  { tenantId: tenant.id, userHash: personHash(ownerId) },
                  "Membership for owner already has owner=true",
                );
              }
            } else {
              // Create new membership with owner=true
              const membership = new MembershipModel({
                tenantId: tenant.id,
                userId: ownerId,
                roles: [],
                owner: true,
                status: "active",
                source: "invite",
              });

              await membership.save();
              migratedOwners++;
              logger.info(
                { tenantId: tenant.id, userHash: personHash(ownerId) },
                "Created membership for owner with owner=true",
              );
            }
          } catch (error) {
            logger.error(
              {
                err: error,
                tenantId: tenant.id,
                userHash: personHash(ownerId),
              },
              "Error processing owner",
            );
          }
        }
      } else {
        logger.info({ tenantId: tenant.id }, "No owner users found");
      }
    }

    await Tenant.updateMany(
      {},
      { $unset: { users: 1, ownerUserIds: 1 } },
      { runValidators: false, strict: false },
    );
    logger.info(
      {
        tenantsProcessed: tenants.length,
        usersFound: totalUsers,
        usersMigrated: migratedUsers,
        usersSkipped: skippedUsers,
        ownersProcessed: totalOwners,
        ownerMembershipsCreated: migratedOwners,
        ownerMembershipsUpdated: updatedOwners,
      },
      "Migration of users to memberships completed",
    );
  },

  down: async function (mongoose) {
    logger.info(
      "Reverting migration: removing memberships created from tenant users and resetting owner flags",
    );

    const Tenant = mongoose.model("Tenant");
    const MembershipModel = mongoose.model("Membership");

    // Get all tenants
    const tenants = await Tenant.find({});
    let removedCount = 0;
    let resetOwnerCount = 0;

    for (const tenant of tenants) {
      // Process regular users
      if (tenant.users && tenant.users.length > 0) {
        for (const user of tenant.users) {
          // Delete memberships that were created from tenant users
          const result = await MembershipModel.deleteOne({
            tenantId: tenant.id,
            userId: user.userId,
          });

          if (result.deletedCount > 0) {
            removedCount++;
            logger.info(
              { tenantId: tenant.id, userHash: personHash(user.userId) },
              "Removed membership",
            );
          }
        }
      }

      // Process owner users
      if (tenant.ownerUserIds && tenant.ownerUserIds.length > 0) {
        for (const ownerId of tenant.ownerUserIds) {
          // Check if this user is also in the users array
          const isRegularUser =
            tenant.users &&
            tenant.users.some((user) => user.userId === ownerId);

          if (isRegularUser) {
            // If the user is also a regular user, just reset the owner flag
            const result = await MembershipModel.updateOne(
              { tenantId: tenant.id, userId: ownerId },
              { $set: { owner: false } },
            );

            if (result.modifiedCount > 0) {
              resetOwnerCount++;
              logger.info(
                { tenantId: tenant.id, userHash: personHash(ownerId) },
                "Reset owner flag",
              );
            }
          } else {
            // If the user is only an owner, remove the membership
            const result = await MembershipModel.deleteOne({
              tenantId: tenant.id,
              userId: ownerId,
            });

            if (result.deletedCount > 0) {
              removedCount++;
              logger.info(
                { tenantId: tenant.id, userHash: personHash(ownerId) },
                "Removed membership for owner",
              );
            }
          }
        }
      }
    }

    logger.info(
      { membershipsRemoved: removedCount, ownerFlagsReset: resetOwnerCount },
      "Reverting the migration of users to memberships completed",
    );
  },
};
