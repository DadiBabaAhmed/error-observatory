import { createOrder, listOrders, type Order } from './api';

const form = document.querySelector<HTMLFormElement>('#order-form')!;
const list = document.querySelector<HTMLUListElement>('#orders')!;
const status = document.querySelector<HTMLParagraphElement>('#status')!;

function renderOrders(orders: Order[]): void {
  list.replaceChildren(
    ...orders.map((order) => {
      const li = document.createElement('li');
      li.textContent = `#${order.id} — ${order.item} × ${order.quantity}`;
      return li;
    }),
  );
}

async function refresh(): Promise<void> {
  try {
    renderOrders(await listOrders());
    status.textContent = '';
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = new FormData(form);
  try {
    await createOrder(String(data.get('item')), Number(data.get('quantity')));
    form.reset();
    await refresh();
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
  }
});

void refresh();
