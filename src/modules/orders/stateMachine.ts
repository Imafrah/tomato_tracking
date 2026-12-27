import type { OrderRecord, OrderStatus, UserRole } from '../../db/types.js';
import { AppError } from '../../utils/errors.js';

const LEGAL_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function validateOrderTransition(
  order: OrderRecord,
  nextStatus: OrderStatus,
  actorRole: UserRole,
  actorId: string
): void {
  const allowedNext = LEGAL_TRANSITIONS[order.status];
  if (!allowedNext.includes(nextStatus)) {
    throw new AppError(
      409,
      'ILLEGAL_STATUS_TRANSITION',
      `Cannot transition order from ${order.status} to ${nextStatus}`,
      { current_status: order.status, requested_status: nextStatus, allowed: allowedNext }
    );
  }

  if (nextStatus === 'ACCEPTED') {
    if (order.payment_status !== 'PAID') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted until payment has succeeded'
      );
    }
    if (actorRole !== 'restaurant' && actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only restaurant or admin can accept orders');
    }
    if (actorRole === 'restaurant' && order.restaurant_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot accept orders for another restaurant');
    }
  }

  if (nextStatus === 'READY') {
    if (actorRole !== 'restaurant' && actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only restaurant or admin can mark order READY');
    }
    if (actorRole === 'restaurant' && order.restaurant_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot mark orders READY for another restaurant');
    }
  }

  if (nextStatus === 'PICKED_UP' || nextStatus === 'DELIVERED') {
    if (actorRole !== 'rider' && actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', `Only assigned rider or admin can mark order ${nextStatus}`);
    }
    if (actorRole === 'rider' && order.rider_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can update this order');
    }
    if (!order.rider_id) {
      throw new AppError(409, 'NO_RIDER_ASSIGNED', `Cannot mark order ${nextStatus} without an assigned rider`);
    }
  }

  if (nextStatus === 'CANCELLED') {
    if (actorRole === 'customer') {
      if (order.customer_id !== actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot cancel another customer order');
      }
      if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
        throw new AppError(
          409,
          'CANCELLATION_NOT_ALLOWED',
          'Customers can only cancel orders before they are READY'
        );
      }
    } else if (actorRole === 'restaurant') {
      if (order.restaurant_id !== actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot cancel another restaurant order');
      }
    } else if (actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Riders cannot cancel orders');
    }
  }
}
