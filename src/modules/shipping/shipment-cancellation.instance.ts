import { orderShipmentRepository } from './repositories/order-shipment.repository'
import { createShipmentCancellationService } from './services/shipment-cancellation.service'
import { enqueueShipmentBooking } from './jobs/shipment-booking.job'
import { alertAdmins } from './shipping.notifications'
import { terminal } from './shipping.shared'

export const shipmentCancellationService = createShipmentCancellationService({
  shipments: orderShipmentRepository,
  terminal,
  requestBooking: enqueueShipmentBooking,
  alertAdmins: (shipment, body, metadata) => alertAdmins(shipment.orderId, shipment.id, body, metadata ?? {}),
})
