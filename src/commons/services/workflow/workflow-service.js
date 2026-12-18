const BookingManager = require("../../data-managers/booking-manager");
const WorkflowManager = require("../../data-managers/workflow-manager");
const { EmailAction, BookingStatusAction } = require("./workflow-action");
const { DOMAIN } = require("../authorization/reach");
const createComponentLogger = require("../../../middleware/logger");

const logger = createComponentLogger("workflow-service");

class WorkflowService {
  static async updateWorkflow(tenantId, workflow) {
    const currentWorkflow = await WorkflowManager.getWorkflow(tenantId);

    if (!currentWorkflow) {
      return;
    }
    const statesMap = new Map(currentWorkflow.states.map((s) => [s.id, s]));

    const newStates = workflow.states.map((newState) => {
      const existingState = statesMap.get(newState.id);
      return {
        id: newState.id,
        name: newState.name,
        actions: newState.actions || [],
        tasks: existingState ? existingState.tasks : [],
      };
    });

    Object.assign(currentWorkflow, {
      active: workflow.active,
      description: workflow.description,
      name: workflow.name,
      states: newStates,
      eventStateMapping: workflow.eventStateMapping,
    });

    const stateIds = newStates.map((s) => s.id);
    for (const key in currentWorkflow.eventStateMapping) {
      if (
        currentWorkflow.eventStateMapping[key] &&
        !stateIds.includes(currentWorkflow.eventStateMapping[key])
      ) {
        currentWorkflow.eventStateMapping[key] = "";
      }
    }

    return await WorkflowManager.updateWorkflow(tenantId, currentWorkflow);
  }

  static async handleWorkflowEvent(
    tenantId,
    bookingId,
    event,
    skipBookingStatus = false,
  ) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);
    if (workflow && workflow.active) {
      const eventState = await WorkflowService.getEventState(tenantId, event);
      if (eventState && eventState.id) {
        await WorkflowService.updateTask(
          tenantId,
          bookingId,
          eventState.id,
          0,
          skipBookingStatus,
        );
      }
    }
    return true;
  }

  static async getEventState(tenantId, event) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);

    if (!workflow || !workflow.states) {
      return null;
    }

    const stateId = workflow.eventStateMapping
      ? workflow.eventStateMapping[event]
      : null;

    if (!stateId) {
      return null;
    }

    const status = workflow.states.find((status) => status.id === stateId);

    return status || null;
  }

  static async getStatusByBookingId(tenantId, bookingId) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);

    if (!workflow || !workflow.states) {
      return null;
    }

    const status = workflow.states.find((status) =>
      status.tasks.some((task) => task.id === bookingId),
    );

    return status || null;
  }

  static async getBookingStatusAction(tenantId, bookingStatus) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);

    if (!workflow || !workflow.states) {
      return null;
    }
    const status = workflow.states.find(({ actions }) =>
      actions.some(
        (action) =>
          action.type === "bookingStatus" &&
          action.bookingStatus.some((status) => status === bookingStatus),
      ),
    );

    return status || null;
  }

  static async updateTask(
    tenantId,
    taskId,
    destination,
    newIndex,
    skipBookingStatus,
  ) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);

    if (!workflow || !workflow.states) {
      return;
    }

    const fromStatus = workflow?.states.find((status) =>
      status.tasks.some((task) => task.id === taskId),
    );

    if (destination === "archive") {
      return await WorkflowService.archiveTask(tenantId, taskId);
    }

    if (fromStatus) {
      moveTask(workflow.states, fromStatus.id, destination, taskId, newIndex);
      await WorkflowManager.updateTasks(tenantId, workflow.id, workflow.states);
      if (fromStatus.id !== destination) {
        await runActions(
          workflow.states,
          fromStatus.id,
          destination,
          taskId,
          tenantId,
          skipBookingStatus,
        );
      }
    } else {
      const booking = await BookingManager.getBooking(taskId, tenantId, DOMAIN);
      if (!booking) {
        throw new Error("Booking not found");
      }
      addTask(workflow.states, destination, taskId, newIndex);
      await WorkflowManager.updateTasks(tenantId, workflow.id, workflow.states);
      await WorkflowManager.removeTaskFromArchive(
        tenantId,
        workflow.id,
        taskId,
      );
      await runActions(
        workflow.states,
        fromStatus?.id,
        destination,
        taskId,
        tenantId,
        skipBookingStatus,
      );
    }
    return await WorkflowManager.getWorkflow(tenantId, true);
  }

  static async archiveTask(tenantId, taskId) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);

    if (!workflow || !workflow.states) {
      return;
    }

    const fromAction = workflow.states.find((status) =>
      status.tasks.find((task) => task.id === taskId),
    );

    archiveTask(workflow.states, workflow.archive, fromAction?.id, taskId);
    await WorkflowManager.updateTasks(tenantId, workflow.id, workflow.states);
    await WorkflowManager.archiveTask(tenantId, workflow.id, workflow.archive);

    return await WorkflowManager.getWorkflow(tenantId, true);
  }

  static async removeTask(tenantId, taskId) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);

    if (!workflow || !workflow.states) {
      return;
    }

    removeTask(workflow.states, taskId);

    await WorkflowManager.updateTasks(tenantId, workflow.id, workflow.states);
    return await WorkflowManager.getWorkflow(tenantId, true);
  }

  static async getBacklog(tenantId) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);

    if (!workflow || !workflow.active) {
      return [];
    }

    const trackedBookings = [];

    for (const status of workflow.states) {
      for (const task of status.tasks) {
        trackedBookings.push(task.id);
      }
    }

    for (const booking of workflow.archive) {
      trackedBookings.push(booking.id);
    }

    const rawBacklog = await BookingManager.getBookingsCustomFilter(
      tenantId,
      { id: { $nin: trackedBookings } },
      DOMAIN,
    );

    return rawBacklog.map((booking) => {
      return {
        id: booking.id,
        added: null,
      };
    });
  }

  static buildWorkflowStatusMap(workflow) {
    if (!workflow?.active) {
      return null;
    }

    const statusByBookingId = new Map();

    for (const status of workflow.states) {
      for (const task of status.tasks) {
        statusByBookingId.set(task.id, status.id);
      }
    }

    for (const task of workflow.archive) {
      statusByBookingId.set(task.id, "archive");
    }

    return statusByBookingId;
  }

  static async getWorkflowStatusMap(tenantId) {
    const workflow = await WorkflowManager.getWorkflow(tenantId);
    return WorkflowService.buildWorkflowStatusMap(workflow);
  }

  static resolveWorkflowStatus(statusMap, bookingId) {
    if (!statusMap) {
      return null;
    }

    return statusMap.get(bookingId) ?? null;
  }

  static async getWorkflowStatus(tenantId, bookingID) {
    const statusMap = await WorkflowService.getWorkflowStatusMap(tenantId);
    return WorkflowService.resolveWorkflowStatus(statusMap, bookingID);
  }
}

module.exports = WorkflowService;

function moveTask(
  statusList,
  sourceStatusId,
  destinationStatusId,
  taskId,
  position,
) {
  if (position === null || position === undefined) {
    return;
  }
  const sourceStatus = statusList.find((s) => s.id === sourceStatusId);
  const destinationStatus = statusList.find(
    (s) => s.id === destinationStatusId,
  );

  const task = sourceStatus.tasks.find((task) => task.id === taskId);

  if (!task) {
    return;
  }

  if (sourceStatusId !== destinationStatusId) {
    task.added = Date.now();
  }

  const taskIndex = sourceStatus.tasks.indexOf(task);
  if (taskIndex === -1) {
    return;
  }

  if (sourceStatus) {
    sourceStatus.tasks.splice(taskIndex, 1);
  }

  if (destinationStatus) {
    destinationStatus.tasks.splice(position, 0, {
      id: task.id,
      added: task.added,
    });
  }
}

function addTask(statusList, destinationStatusId, taskId, position) {
  const destinationStatus = statusList.find(
    (s) => s.id === destinationStatusId,
  );

  if (!destinationStatus) {
    return;
  }

  destinationStatus.tasks.splice(position, 0, {
    id: taskId,
    added: Date.now(),
  });
}

/**
 * Runs the actions of the column a booking was moved into, one after the
 * other in their order: a later one may need what an earlier one did
 * (confirm, then paid). One that fails is recorded in the log and the rest
 * still run; the move stands either way, so this never throws.
 */
async function runActions(
  statusList,
  fromStatusId,
  destinationStatusId,
  taskId,
  tenantId,
  skipBookingStatus,
) {
  const sourceStatus = statusList.find((s) => s.id === fromStatusId);

  const destinationStatus = statusList.find(
    (s) => s.id === destinationStatusId,
  );

  if (!destinationStatus) {
    return;
  }

  for (const action of destinationStatus.actions) {
    let actionClass;
    if (action.type === "email") {
      actionClass = new EmailAction(
        action,
        sourceStatus?.name || "Backlog",
        destinationStatus.name,
        taskId,
        tenantId,
      );
    }
    if (action.type === "bookingStatus" && !skipBookingStatus) {
      actionClass = new BookingStatusAction(action, taskId, tenantId);
    }

    if (!actionClass) {
      continue;
    }

    try {
      await actionClass.execute();
    } catch (err) {
      logger.error(
        {
          logEvent: "workflow.action",
          tenantId,
          bookingId: taskId,
          actionType: action.type,
          result: "failed",
          err,
        },
        `Workflow action ${action.type}: failed`,
      );
    }
  }
}

function archiveTask(statusList, archive, sourceStatusId, taskId) {
  if (sourceStatusId) {
    const sourceStatus = statusList.find((s) => s.id === sourceStatusId);

    const task = sourceStatus.tasks.find((task) => task.id === taskId);

    if (!task) {
      return;
    }

    const taskIndex = sourceStatus.tasks.indexOf(task);
    if (taskIndex === -1) {
      return;
    }

    sourceStatus.tasks.splice(taskIndex, 1);
  }

  if (archive.find((task) => task.id === taskId)) {
    return;
  }

  archive.push({ id: taskId, added: Date.now() });
}

function removeTask(statusList, taskId) {
  const sourceStatus = statusList.find((status) =>
    status.tasks.find((task) => task.id === taskId),
  );

  if (sourceStatus) {
    const taskIndex = sourceStatus.tasks.findIndex(
      (task) => task.id === taskId,
    );
    sourceStatus.tasks.splice(taskIndex, 1);
  }
}
