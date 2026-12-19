-- decline_order(uuid) and advance_order_status(uuid, order_status) let an active kitchen owner set an order to
-- 'cancelled' directly. On a paid order that cancels it with no refund: pay_status stays 'paid', the cook's sale
-- stays in the ledger and the customer is never refunded. The app never calls either function; cancelling goes
-- through the decline-order Edge Function (refund first, then finalize_order_cancel) and fulfilment goes through
-- update_order_status, which refuses 'cancelled'. Only anon and public were revoked before (20260710215647,
-- 20260710215727), so signed-in users could still run them.
revoke execute on function public.decline_order(uuid) from public, anon, authenticated;
revoke execute on function public.advance_order_status(uuid, public.order_status) from public, anon, authenticated;
grant execute on function public.decline_order(uuid) to service_role;
grant execute on function public.advance_order_status(uuid, public.order_status) to service_role;
