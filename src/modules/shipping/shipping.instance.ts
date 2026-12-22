import { randomUUID } from 'node:crypto'
import { ValidationError } from '@/common/errors'
import { artworkRepository } from '@/modules/artwork/repositories/artwork.repository'
import { cartService } from '@/modules/cart/services/cart.service'
import { RedisKeys, RedisTTL } from '@/modules/redis/redis.client'
import { sellerRepository } from '@/modules/seller/repositories/seller.repository'
import { shippingAddressRepository } from '@/modules/shipping-address/repositories/shipping-address.repository'
import { createAddressValidationService } from './services/address-validation.service'
import { canShipToCountry } from './services/shipping-eligibility.service'
import { createShippingQuoteService, type QuoteDestination } from './services/shipping-quote.service'
import { cache, locations, packaging, terminal } from './shipping.shared'

const quoteService = createShippingQuoteService({
  loadCartItems: (buyerId, cartItemIds) => cartService.validateItemsForCheckout(buyerId, cartItemIds),
  loadArtwork: (artworkId) => artworkRepository.findPurchasableById(artworkId),
  loadSeller: (sellerId) => sellerRepository.findByUserId(sellerId),
  locations,
  packaging,
  terminal,
  cache,
  keys: { quote: RedisKeys.shippingQuote, dedupe: RedisKeys.terminalQuoteDedupe },
  ttl: { quote: RedisTTL.shippingQuote, dedupe: RedisTTL.terminalQuoteDedupe },
  canShipToCountry,
  now: () => new Date(),
  newId: () => randomUUID(),
})

const addressValidation = createAddressValidationService({
  terminal,
  cache,
  cacheKey: RedisKeys.addressValidation,
  ttlSeconds: RedisTTL.addressValidation,
})

export interface InlineDestination {
  country_code: string
  state: string
  city: string
  postal_code?: string
}

async function resolveDestination(
  buyerId: string,
  input: { shippingAddressId?: string; shippingAddress?: InlineDestination },
): Promise<QuoteDestination> {
  if (input.shippingAddressId) {
    const saved = await shippingAddressRepository.findById(input.shippingAddressId, buyerId)
    if (!saved) {
      throw new ValidationError('Validation failed', { shipping_address_id: 'Shipping address not found' })
    }
    const postalCode = saved.postal_code?.trim()
    return {
      countryCode: saved.country_code.toUpperCase(),
      state: saved.state,
      city: saved.city,
      ...(postalCode ? { postalCode } : {}),
    }
  }

  const inline = input.shippingAddress
  if (!inline) {
    throw new ValidationError('Validation failed', {
      shipping_address: 'Provide either shipping_address_id or shipping_address',
    })
  }
  const postalCode = inline.postal_code?.trim()
  return {
    countryCode: inline.country_code.toUpperCase(),
    state: inline.state.trim(),
    city: inline.city.trim(),
    ...(postalCode ? { postalCode } : {}),
  }
}

export const shippingService = {
  async quote(input: {
    buyerId: string
    cartItemIds: string[]
    shippingAddressId?: string
    shippingAddress?: InlineDestination
  }) {
    const destination = await resolveDestination(input.buyerId, {
      ...(input.shippingAddressId ? { shippingAddressId: input.shippingAddressId } : {}),
      ...(input.shippingAddress ? { shippingAddress: input.shippingAddress } : {}),
    })
    return quoteService.quote({ buyerId: input.buyerId, cartItemIds: input.cartItemIds, destination })
  },
  getStoredQuote: quoteService.getStoredQuote,
  validateAddress: addressValidation.validate,
}
