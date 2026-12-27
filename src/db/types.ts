export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED';

export type DelayReason =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'DISPATCH_TIMEOUT'
  | 'RIDER_OFFLINE'
  | 'TRANSIT_DELAY'
  | 'CANCELLED';

export interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  name: string;
  created_at: number;
}

export interface RiderRecord {
  id: string;
  user_id: string;
  capacity: number;
  active_orders_count: number;
  is_online: number; // 0 or 1
  last_lat: number | null;
  last_lng: number | null;
  last_seen_at: number | null;
}

export interface RestaurantRecord {
  id: string;
  user_id: string;
  name: string;
  lat: number;
  lng: number;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items_json: string;
  total: number;
  surge_multiplier: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  promised_eta_seconds: number;
  placed_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export interface DispatchOfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  attempt_number: number;
  distance_km: number;
  is_batched: number;
  created_at: number;
  expires_at: number;
  responded_at: number | null;
}

export interface OrderEventRecord {
  id: number;
  order_id: string;
  event_type: string;
  payload_json: string;
  created_at: number;
}
