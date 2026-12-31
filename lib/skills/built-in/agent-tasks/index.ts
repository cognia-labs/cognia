/**
 * Task board built-in skill family (ADR-0288 §13): how an assistant supervises
 * the work it handed out.
 *
 * | id                | mutation | tool              | asks the user                       |
 * |-------------------|----------|-------------------|-------------------------------------|
 * | agent_task.list   | read     | agent_task_list   |                                     |
 * | agent_task.get    | read     | agent_task_get    |                                     |
 * | agent_task.stop   | write    | agent_task_stop   | when not started here               |
 * | agent_task.steer  | write    | agent_task_steer  | when not started here               |
 * | agent_task.retry  | write    | agent_task_retry  | when not started here               |
 * | agent_task.rework | write    | agent_task_rework | when not started here, or the third |
 *
 * No tool accepts a result, ends it, or opens accepted work again.
 */

import "./list"
import "./get"
import "./stop"
import "./steer"
import "./retry"
import "./rework"
