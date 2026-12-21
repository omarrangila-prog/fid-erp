'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Input, Select, Textarea } from '@/components/ui/input';
import { editGoodsReceiptAction } from '@/server/actions/trading-actions';

type Values = { receiptDate: string; warehouseId: string; reference: string; notes: string };

export function GoodsReceiptEditForm({ id, warehouses, initial }: { id: string; warehouses: Array<{ id: string; name: string }>; initial: Values }) {
  const router = useRouter();
  const [v, setV] = React.useState(initial);
  const [pending, startTransition] = React.useTransition();
  const set = (key: keyof Values) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setV((p) => ({ ...p, [key]: e.target.value }));
  const save = () =>
    startTransition(async () => {
      const result = await editGoodsReceiptAction(id, v);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(result.data.message);
      router.push('/goods-receipts');
    });
  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Receipt date" htmlFor="grn-date" required>
            <Input id="grn-date" type="date" value={v.receiptDate} onChange={set('receiptDate')} data-testid="grn-date" />
          </Field>
          <Field label="Warehouse" htmlFor="grn-warehouse" required>
            <Select id="grn-warehouse" value={v.warehouseId} onChange={set('warehouseId')} data-testid="grn-warehouse">
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Reference" htmlFor="grn-reference">
            <Input id="grn-reference" value={v.reference} onChange={set('reference')} />
          </Field>
          <Field label="Notes" htmlFor="grn-notes">
            <Textarea id="grn-notes" rows={2} value={v.notes} onChange={set('notes')} />
          </Field>
        </div>
        <div className="flex justify-end">
          <Button type="button" onClick={save} disabled={!v.receiptDate || !v.warehouseId || pending} loading={pending} data-testid="grn-save">
            Save correction
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
