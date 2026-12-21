"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  diffEntity,
  getAuditActorFromSession,
  getRequestContext,
  safeWriteAuditLog,
} from "@/lib/audit-log";
import { db } from "@/lib/db";
import { invalidateTransactionCustomerOptions } from "@/lib/transaction-options";
import { AuditAction, type Prisma } from "@/lib/generated/prisma";
import { requirePermission } from "@/lib/require-auth";
import { generateCustomerCode } from "@/lib/entity-code";
import {
  getTaxIdCheckDigitError,
  normalizeOptionalTaxId,
  TAX_ID_INVALID_MESSAGE,
  TAX_ID_LENGTH,
  TAX_ID_MAX_MESSAGE,
} from "@/lib/tax-id";
import { CUSTOMER_PHONE_EXAMPLE, normalizeCustomerPhone } from "@/lib/customer-phone";

/** Upper bound of Customer.defaultShippingFee, Decimal(10,2). */
const MAX_SHIPPING_FEE = 99_999_999.99;
const SHIPPING_FEE_ERROR = "ค่าจัดส่งต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป และมีทศนิยมไม่เกิน 2 ตำแหน่ง";

const customerSchema = z.object({
  name:             z.string().min(1, "กรุณาระบุชื่อลูกค้า").max(100),
  phone:            z.preprocess(
    (value) => {
      try {
        return normalizeCustomerPhone(value);
      } catch {
        return "__INVALID_PHONE__";
      }
    },
    z.string().refine((value) => value !== "__INVALID_PHONE__", {
      message: `กรุณาระบุเบอร์โทรศัพท์ในรูปแบบ ${CUSTOMER_PHONE_EXAMPLE}`,
    }).optional(),
  ),
  address:          z.string().max(300).optional(),
  shippingAddress:  z.string().max(500).optional(),
  taxId:            z.string().max(TAX_ID_LENGTH, TAX_ID_MAX_MESSAGE).regex(/^\d{13}$/, TAX_ID_INVALID_MESSAGE).optional(),
  note:             z.string().max(500).optional(),
  creditTerm:       z.coerce.number().int().min(0).max(365).optional(),
  defaultLatitude:  z.coerce.number().finite().gte(-90).lte(90).optional(),
  defaultLongitude: z.coerce.number().finite().gte(-180).lte(180).optional(),
  defaultShippingFee: z.coerce
    .number(SHIPPING_FEE_ERROR)
    .min(0, SHIPPING_FEE_ERROR)
    .max(MAX_SHIPPING_FEE, "ค่าจัดส่งสูงเกินไป")
    .multipleOf(0.01, SHIPPING_FEE_ERROR)
    .optional(),
  customerTypeId:   z.preprocess(
    (value) => (value === "" || value == null ? undefined : value),
    z.string().max(50).regex(/^[a-z0-9]+$/, "รหัสประเภทลูกค้าไม่ถูกต้อง").optional(),
  ),
});

function toAuditCustomer(customer: {
  id: string;
  code: string | null;
  name: string;
  phone: string | null;
  address: string | null;
  shippingAddress: string | null;
  taxId: string | null;
  note: string | null;
  creditTerm: number | null;
  defaultShippingFee: Prisma.Decimal | null;
  source: string;
  lineUserId: string | null;
  lineLinkedAt: Date | null;
  isActive: boolean;
  customerTypeId?: string | null;
}) {
  return {
    id: customer.id,
    code: customer.code,
    name: customer.name,
    phone: customer.phone,
    address: customer.address,
    shippingAddress: customer.shippingAddress,
    taxId: customer.taxId,
    note: customer.note,
    creditTerm: customer.creditTerm,
    defaultShippingFee: customer.defaultShippingFee,
    source: customer.source,
    lineUserId: customer.lineUserId,
    lineLinkedAt: customer.lineLinkedAt,
    isActive: customer.isActive,
    customerTypeId: customer.customerTypeId ?? null,
  };
}

export async function createCustomer(
  formData: FormData
): Promise<{ success?: boolean; id?: string; error?: string }> {
  const session = await requirePermission("customers.create").catch(() => null);
  if (!session?.user?.id) return { error: "ไม่มีสิทธิ์เข้าถึง" };

  const parsed = customerSchema.safeParse({
    name:            formData.get("name"),
    phone:           formData.get("phone")           || undefined,
    address:         formData.get("address")         || undefined,
    shippingAddress: formData.get("shippingAddress") || undefined,
    taxId:           normalizeOptionalTaxId(formData.get("taxId")),
    note:            formData.get("note")            || undefined,
    creditTerm:      formData.get("creditTerm")      || undefined,
    defaultLatitude:  formData.get("defaultLatitude")  || undefined,
    defaultLongitude: formData.get("defaultLongitude") || undefined,
    defaultShippingFee: formData.get("defaultShippingFee") || undefined,
    customerTypeId:  formData.get("customerTypeId")  || undefined,
  });
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const { name, phone, address, shippingAddress, taxId, note, creditTerm, defaultLatitude, defaultLongitude, defaultShippingFee, customerTypeId } = parsed.data;
  const taxIdError = getTaxIdCheckDigitError(taxId, null);
  if (taxIdError) return { error: taxIdError };
  const code = await generateCustomerCode();

  try {
    const requestContext = await getRequestContext();
    const customer = await db.customer.create({
      data: {
        code,
        name,
        phone:            phone            ?? null,
        address:          address          ?? null,
        shippingAddress:  shippingAddress  ?? null,
        taxId:            taxId            ?? null,
        note:             note             ?? null,
        creditTerm:       creditTerm       ?? null,
        defaultLatitude:  defaultLatitude  ?? null,
        defaultLongitude: defaultLongitude ?? null,
        defaultShippingFee: defaultShippingFee ?? null,
        customerTypeId:   customerTypeId   ?? null,
      },
      select: {
        id: true,
        code: true,
        name: true,
        phone: true,
        address: true,
        shippingAddress: true,
        taxId: true,
        note: true,
        creditTerm: true,
        defaultShippingFee: true,
        source: true,
        lineUserId: true,
        lineLinkedAt: true,
        isActive: true,
        customerTypeId: true,
      },
    });
    await safeWriteAuditLog({
      ...getAuditActorFromSession(session),
      ...requestContext,
      action: AuditAction.CREATE,
      entityType: "Customer",
      entityId: customer.id,
      entityRef: customer.code ?? customer.name,
      after: toAuditCustomer(customer),
    });
    revalidatePath("/admin/customers");
    invalidateTransactionCustomerOptions();
    return { success: true, id: customer.id };
  } catch (err) {
    console.error("[createCustomer]", err);
    if (err && typeof err === "object" && "code" in err && err.code === "P2002") {
      return { error: "เบอร์โทรนี้มีอยู่ในระบบแล้ว" };
    }
    return { error: "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง" };
  }
}

export async function updateCustomer(
  id: string,
  formData: FormData
): Promise<{ success?: boolean; error?: string }> {
  const session = await requirePermission("customers.update").catch(() => null);
  if (!session?.user?.id) return { error: "ไม่มีสิทธิ์เข้าถึง" };

  const parsed = customerSchema.safeParse({
    name:             formData.get("name"),
    phone:            formData.get("phone")            || undefined,
    address:          formData.get("address")          || undefined,
    shippingAddress:  formData.get("shippingAddress")  || undefined,
    taxId:            normalizeOptionalTaxId(formData.get("taxId")),
    note:             formData.get("note")             || undefined,
    creditTerm:       formData.get("creditTerm")       || undefined,
    defaultLatitude:  formData.get("defaultLatitude")  || undefined,
    defaultLongitude: formData.get("defaultLongitude") || undefined,
    defaultShippingFee: formData.get("defaultShippingFee") || undefined,
    customerTypeId:   formData.get("customerTypeId")   || undefined,
  });
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const { name, phone, address, shippingAddress, taxId, note, creditTerm, defaultLatitude, defaultLongitude, defaultShippingFee, customerTypeId } = parsed.data;

  try {
    const requestContext = await getRequestContext();
    const existingCustomer = await db.customer.findUnique({
      where: { id },
      select: {
        id: true,
        code: true,
        name: true,
        phone: true,
        address: true,
        shippingAddress: true,
        taxId: true,
        note: true,
        creditTerm: true,
        defaultShippingFee: true,
        source: true,
        lineUserId: true,
        lineLinkedAt: true,
        isActive: true,
        customerTypeId: true,
      },
    });
    if (!existingCustomer) {
      return { error: "Customer not found" };
    }
    // Only a new or changed tax ID must pass the check digit; the stored one may be saved again as it is.
    const taxIdError = getTaxIdCheckDigitError(taxId, existingCustomer.taxId);
    if (taxIdError) return { error: taxIdError };

    const updatedCustomer = await db.customer.update({
      where: { id },
      data: {
        name,
        phone:            phone            ?? null,
        address:          address          ?? null,
        shippingAddress:  shippingAddress  ?? null,
        taxId:            taxId            ?? null,
        note:             note             ?? null,
        creditTerm:       creditTerm       ?? null,
        defaultLatitude:  defaultLatitude  ?? null,
        defaultLongitude: defaultLongitude ?? null,
        defaultShippingFee: defaultShippingFee ?? null,
        customerTypeId:   customerTypeId   ?? null,
        isActive:         true,
      },
      select: {
        id: true,
        code: true,
        name: true,
        phone: true,
        address: true,
        shippingAddress: true,
        taxId: true,
        note: true,
        creditTerm: true,
        defaultShippingFee: true,
        source: true,
        lineUserId: true,
        lineLinkedAt: true,
        isActive: true,
        customerTypeId: true,
      },
    });
    const diff = diffEntity(
      toAuditCustomer(existingCustomer),
      toAuditCustomer(updatedCustomer),
    );

    await safeWriteAuditLog({
      ...getAuditActorFromSession(session),
      ...requestContext,
      action: AuditAction.UPDATE,
      entityType: "Customer",
      entityId: updatedCustomer.id,
      entityRef: updatedCustomer.code ?? updatedCustomer.name,
      before: diff.before,
      after: diff.after,
    });
    revalidatePath("/admin/customers");
    invalidateTransactionCustomerOptions();
    revalidatePath(`/admin/customers/${id}`);
    return { success: true };
  } catch (err) {
    console.error("[updateCustomer]", err);
    if (err && typeof err === "object" && "code" in err && err.code === "P2002") {
      return { error: "เบอร์โทรนี้มีอยู่ในระบบแล้ว" };
    }
    return { error: "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง" };
  }
}

export async function unlinkCustomerLine(
  id: string
): Promise<{ success?: boolean; error?: string }> {
  const session = await requirePermission("customers.update").catch(() => null);
  if (!session?.user?.id) return { error: "ไม่มีสิทธิ์เข้าถึง" };

  try {
    const requestContext = await getRequestContext();
    const existingCustomer = await db.customer.findUnique({
      where: { id },
      select: {
        id: true,
        code: true,
        name: true,
        phone: true,
        address: true,
        shippingAddress: true,
        taxId: true,
        note: true,
        creditTerm: true,
        defaultShippingFee: true,
        source: true,
        lineUserId: true,
        lineLinkedAt: true,
        isActive: true,
      },
    });
    if (!existingCustomer) {
      return { error: "Customer not found" };
    }
    if (!existingCustomer.lineUserId) {
      return { success: true };
    }

    const updatedCustomer = await db.customer.update({
      where: { id },
      data: {
        lineUserId: null,
        lineLinkedAt: null,
      },
      select: {
        id: true,
        code: true,
        name: true,
        phone: true,
        address: true,
        shippingAddress: true,
        taxId: true,
        note: true,
        creditTerm: true,
        defaultShippingFee: true,
        source: true,
        lineUserId: true,
        lineLinkedAt: true,
        isActive: true,
      },
    });
    const diff = diffEntity(
      toAuditCustomer(existingCustomer),
      toAuditCustomer(updatedCustomer),
    );

    await safeWriteAuditLog({
      ...getAuditActorFromSession(session),
      ...requestContext,
      action: AuditAction.UPDATE,
      entityType: "Customer",
      entityId: updatedCustomer.id,
      entityRef: updatedCustomer.code ?? updatedCustomer.name,
      before: diff.before,
      after: diff.after,
      meta: { lineUnlinkedByAdmin: true },
    });
    revalidatePath("/admin/customers");
    invalidateTransactionCustomerOptions();
    revalidatePath(`/admin/customers/${id}`);
    revalidatePath(`/admin/customers/${id}/edit`);
    return { success: true };
  } catch (err) {
    console.error("[unlinkCustomerLine]", err);
    return { error: "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง" };
  }
}

export async function toggleCustomer(
  id: string,
  isActive: boolean
): Promise<{ success?: boolean; error?: string }> {
  const session = await requirePermission("customers.cancel").catch(() => null);
  if (!session?.user?.id) return { error: "ไม่มีสิทธิ์เข้าถึง" };

  try {
    const requestContext = await getRequestContext();
    const existingCustomer = await db.customer.findUnique({
      where: { id },
      select: {
        id: true,
        code: true,
        name: true,
        phone: true,
        address: true,
        shippingAddress: true,
        taxId: true,
        note: true,
        creditTerm: true,
        defaultShippingFee: true,
        source: true,
        lineUserId: true,
        lineLinkedAt: true,
        isActive: true,
      },
    });
    if (!existingCustomer) {
      return { error: "Customer not found" };
    }

    const updatedCustomer = await db.customer.update({
      where: { id },
      // Deactivation also releases the LINE link so the LINE account can be
      // linked again later instead of hitting a unique conflict on lineUserId.
      // Reactivation never restores it; the customer links again through LIFF.
      data: isActive ? { isActive } : { isActive, lineUserId: null, lineLinkedAt: null },
      select: {
        id: true,
        code: true,
        name: true,
        phone: true,
        address: true,
        shippingAddress: true,
        taxId: true,
        note: true,
        creditTerm: true,
        defaultShippingFee: true,
        source: true,
        lineUserId: true,
        lineLinkedAt: true,
        isActive: true,
      },
    });
    const diff = diffEntity(
      toAuditCustomer(existingCustomer),
      toAuditCustomer(updatedCustomer),
    );

    await safeWriteAuditLog({
      ...getAuditActorFromSession(session),
      ...requestContext,
      action: isActive ? AuditAction.UPDATE : AuditAction.CANCEL,
      entityType: "Customer",
      entityId: updatedCustomer.id,
      entityRef: updatedCustomer.code ?? updatedCustomer.name,
      before: diff.before,
      after: diff.after,
      // A deactivation that released a LINE link counts as an admin unlink, so a
      // later LIFF link after reactivation is reported as a relink.
      meta: !isActive && existingCustomer.lineUserId ? { isActive, lineUnlinkedByAdmin: true } : { isActive },
    });
    revalidatePath("/admin/customers");
    invalidateTransactionCustomerOptions();
    return { success: true };
  } catch (err) {
    console.error("[toggleCustomer]", err);
    return { error: "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง" };
  }
}
