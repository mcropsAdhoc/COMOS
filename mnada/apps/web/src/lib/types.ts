export interface Money { amount: string; currency: string }
export interface Quote { id: string; source: Money; fee: Money & { bps: number }; net: Money; destination: Money; rate: string; rateAsOf: string; expiresAt: string; rail: string }
export interface PaymentDetail {
  id: string; organisationId: string; beneficiaryId: string | null; makerId: string; approverId: string | null; sourceCountry: string; destinationCountry: string;
  amount: Money; state: string; heldFrom: string | null; version: number; fundsReceived: boolean; receivedAmount: string | null; quote: Quote | null; funding: { partner: string | null; reference: string; amount: Money } | null;
}
export interface PaymentRow { paymentId: string; state: string; amount: Money; fee: string | null; destination: Money | null; beneficiaryName: string | null; createdAt: string; paidAt: string | null; organisationId?: string; organisationName?: string }
export interface Page<T> { items: T[]; nextCursor: string | null }
export interface TimelineItem { at: string; label: string; from: string | null; to: string | null; by?: string | null; reason?: string | null }
export interface Corridor { sourceCountry: string; destinationCountry: string; sourceCurrency: string; destinationCurrency: string; minAmount: string; maxAmount: string }
export interface BeneficiaryRow { id: string; name: string; country: string; payoutMethod: string; screeningStatus: string }
