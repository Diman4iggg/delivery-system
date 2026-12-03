const $ = (selector) => document.querySelector(selector);
const content = $('#content');
const dialog = $('#dialog');
const editor = $('#editor');
const text = (value) => String(value ?? '—').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = (value) => new Intl.NumberFormat('ru-BY', {style:'currency', currency:'BYN'}).format(value);
const timestamp = (value) => value ? text(value.replace('T', ' ').slice(0, 16)) : '—';
const statusNames = {CREATED:'Новый', CONFIRMED:'Подтверждён', PREPARING:'Готовится', READY:'Готов', DELIVERING:'В пути', COMPLETED:'Завершён', CANCELLED:'Отменён', ACTIVE:'Активен', BLOCKED:'Заблокирован', DELETED:'Удалён'};
const roleNames = {admin:'Администратор', customer:'Клиент', courier:'Курьер'};
const availabilityNames = {AVAILABLE:'На линии', BUSY:'Занят', OFFLINE:'Не на линии'};
const actionNames = {LOGIN:'Вход', CREATE:'Добавление', UPDATE:'Изменение', DELETE:'Удаление', ASSIGN:'Назначение', REFRESH:'Пересчёт'};
const transportNames = {car:'Автомобиль', bicycle:'Велосипед', scooter:'Скутер', on_foot:'Пешком'};
const paymentMethods = {CASH:'Наличными при получении', CARD:'Картой при получении', ONLINE:'Онлайн'};
const paymentStatuses = {PENDING:'Ожидает оплаты', PAID:'Оплачено', FAILED:'Оплата не прошла', REFUNDED:'Возврат выполнен'};
const iconPaths = {
  orders:'M8 4H5a1 1 0 0 0-1 1v15h16V5a1 1 0 0 0-1-1h-3 M8 3h8v4H8z M8 12h8 M8 16h6',
  queue:'M3 7h12v10H3z M15 11h3l3 3v3h-6 M7 19h.01 M17 19h.01 M7 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4 M17 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4',
  dishes:'M3 17h18 M5 15a7 7 0 0 1 14 0 M12 6v2 M2 20h20',
  users:'M14 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M4 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2 M18 5a3 3 0 0 1 0 6 M21 20v-2a4 4 0 0 0-2-3.5',
  audit:'M6 3h9l4 4v14H6z M14 3v5h5 M9 12h7 M9 16h7',
  stats:'M4 4v16h16 M9 16v-4 M13 16V8 M17 16V5',
  restaurants:'M4 10v10h16V10 M3 10l2-6h14l2 6 M3 10c0 3 4 3 4 0 0 3 5 3 5 0 0 3 5 3 5 0 0 3 4 3 4 0 M10 20v-5h4v5',
  cart:'M2 4h3l2 11h12l2-8H6 M9 20h.01 M18 20h.01',
  address:'M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0 M15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  profile:'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2',
  logout:'M10 17l5-5-5-5 M15 12H3 M10 4h10v16H10',
};
const icon = (name) => `<svg class="rail-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${iconPaths[name]}"/></svg>`;
$('#profile-icon').innerHTML = icon('profile');
$('#logout').innerHTML = `${icon('logout')}<span class="rail-label">Выйти</span>`;
let session;
let cart = {restaurant: null, items: new Map()};
let active;
let noticeTimer;
let menuObserver;
let restaurantSearchId = 0;
let restaurantRefresh;

function stopMenuScroll() {
  menuObserver?.disconnect();
  menuObserver = undefined;
}

function restoreCart(login) {
  try {
    const stored = JSON.parse(localStorage.getItem(`delivery.cart.${login}`));
    if (stored?.restaurant?.id && Array.isArray(stored.items)) {
      return {restaurant:stored.restaurant, items:new Map(stored.items.map(item => [item.dish_id,item]))};
    }
  } catch { /* A missing or inaccessible browser store leaves the cart empty. */ }
  return {restaurant:null, items:new Map()};
}

function saveCart() {
  if (session?.role !== 'customer') return;
  updateCartControls();
  try {
    const key = `delivery.cart.${session.login}`;
    if (cart.items.size) localStorage.setItem(key, JSON.stringify({restaurant:cart.restaurant, items:[...cart.items.values()]}));
    else localStorage.removeItem(key);
  } catch { /* The current cart stays usable in memory. */ }
}

const cartTotal = () => [...cart.items.values()].reduce((total, item) => total + item.price * item.quantity, 0);

function updateCartControls() {
  const quantity = [...cart.items.values()].reduce((total, item) => total + item.quantity, 0);
  const navButton = $('#nav button[data-section="cart"]');
  if (navButton) {
    const label = quantity ? `Корзина (${quantity})` : 'Корзина';
    navButton.querySelector('.rail-label').textContent = label;
    navButton.setAttribute('aria-label', label);
    navButton.title = label;
  }
  const shortcut = $('.cart-shortcut');
  if (shortcut) {
    shortcut.hidden = quantity === 0;
    const amount = money(cartTotal());
    shortcut.querySelector('span').textContent = amount;
    shortcut.setAttribute('aria-label', `В корзину, сумма ${amount}`);
  }
}

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function api(path, method = 'GET', data) {
  const headers = {Accept:'application/json'};
  if (session) headers['X-CSRF-Token'] = session.csrf;
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {method, headers, body: data === undefined ? undefined : JSON.stringify(data)});
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = Array.isArray(result?.detail) ? result.detail.map(item => `${item.loc.at(-1)}: ${item.msg}`).join(' · ') : result?.detail;
    throw new RequestError(response.status, detail || 'Сервер не смог обработать запрос');
  }
  return result;
}

function notify(message, error = false) {
  clearTimeout(noticeTimer);
  const notice = $('#notice');
  notice.textContent = message;
  notice.hidden = false;
  notice.classList.toggle('error', error);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 4600);
}

async function run(action) {
  try { await action(); }
  catch (error) {
    if (error.status === 401 && session) { if (dialog.open) dialog.close(); showLogin(); }
    notify(error.message, true);
  }
}

function showLogin() {
  stopMenuScroll();
  clearInterval(restaurantRefresh);
  session = null;
  cart = {restaurant:null, items:new Map()};
  $('#workspace').hidden = true;
  $('#login-screen').hidden = false;
  $('#login-form').reset();
  $('#login-form input').focus();
}

const tag = (value) => `<span class="tag">${text(statusNames[value] ?? value)}</span>`;
const button = (label, attribute, value, primary = false) => `<button type="button" ${primary ? '' : 'class="secondary"'} data-${attribute}="${text(value)}">${text(label)}</button>`;
const option = (id, name, selected) => `<option value="${text(id)}"${String(id) === String(selected) ? ' selected' : ''}>${text(name)}</option>`;
const field = (label, name, value = '', extra = '') => `<label>${text(label)}<input name="${name}" value="${text(value ?? '')}" ${extra}></label>`;
const select = (label, name, options) => `<label>${text(label)}<select name="${name}">${options}</select></label>`;
const tableRows = (rows) => rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('');
const table = (heads, rows) => rows.length ? `<div class="table-box"><table><thead><tr>${heads.map(h => `<th scope="col">${text(h)}</th>`).join('')}</tr></thead><tbody>${tableRows(rows)}</tbody></table></div>` : '<p class="empty">Записей нет</p>';
const formData = (form) => Object.fromEntries(new FormData(form));
const fields = (values) => new URLSearchParams(Object.entries(values).filter(([, value]) => value !== '')).toString();

function edit(title, body, save, buttonText = 'Сохранить', presentation = 'modal') {
  dialog.classList.toggle('drawer', presentation === 'drawer');
  dialog.classList.toggle('order-dialog', presentation === 'order');
  dialog.setAttribute('aria-labelledby','editor-title');
  editor.innerHTML = `<h2 id="editor-title">${text(title)}</h2>${body}<p id="editor-error" class="form-error" role="alert" hidden></p><div class="actions"><button type="submit">${text(buttonText)}</button><button type="button" id="cancel-editor" class="secondary">Отмена</button></div>`;
  if (presentation === 'order') {
    const heading = editor.querySelector('#editor-title');
    heading.tabIndex = -1;
    heading.autofocus = true;
  }
  $('#cancel-editor').onclick = () => dialog.close();
  editor.onsubmit = (event) => {
    event.preventDefault();
    submitOnce(editor, async () => {
      const errorMessage = $('#editor-error');
      errorMessage.hidden = true;
      try {
        await save(formData(editor));
        dialog.close();
      } catch (error) {
        if (error.status === 401) throw error;
        errorMessage.textContent = error.message;
        errorMessage.hidden = false;
        errorMessage.scrollIntoView({block:'nearest'});
      }
    });
  };
  dialog.showModal();
}

function showDetails(title, body) {
  dialog.classList.remove('order-dialog');
  dialog.classList.add('drawer');
  dialog.setAttribute('aria-labelledby','editor-title');
  editor.innerHTML = `<h2 id="editor-title">${text(title)}</h2>${body}<div><button type="button" class="secondary" id="close-details">Закрыть</button></div>`;
  editor.onsubmit = event => event.preventDefault();
  $('#close-details').onclick = () => dialog.close();
  dialog.showModal();
}

function submitOnce(form, action) {
  const submit = form.querySelector('[type=submit]');
  if (submit.disabled) return;
  submit.disabled = true;
  run(async () => {
    try { await action(); }
    finally { submit.disabled = false; }
  });
}

function clicks(key, callback) {
  content.querySelectorAll(`[data-${key}]`).forEach((element) => {
    element.onclick = () => run(() => callback(Number(element.dataset[key])));
  });
}

function clearAndLoad(title) { content.innerHTML = `<h1>${text(title)}</h1><p class="muted">Загрузка…</p>`; }

const sectionStorageKey = (account) => `delivery.section.${account.role}.${account.login}`;

async function navigate(section, render = screens[section].render) {
  stopMenuScroll();
  clearInterval(restaurantRefresh);
  if (section !== 'restaurants') setRestaurantUrl();
  active = section;
  try { sessionStorage.setItem(sectionStorageKey(session), section); }
  catch { /* Navigation still works when storage is disabled. */ }
  document.querySelectorAll('#nav button').forEach(element => {
    if (element.dataset.section === section) element.setAttribute('aria-current', 'page');
    else element.removeAttribute('aria-current');
  });
  clearAndLoad(screens[section].label);
  await render();
}

async function signedIn(account, {restoreSection = false} = {}) {
  session = account;
  if (account.role === 'customer') cart = restoreCart(account.login);
  $('#login-screen').hidden = true;
  $('#workspace').hidden = false;
  const roleLabel = roleNames[account.role] ?? account.role;
  $('#identity').textContent = account.login;
  $('#identity-role').textContent = roleLabel;
  $('#profile-badge').title = account.login + ' · ' + roleLabel;
  const sections = account.role === 'admin' ? ['adminorders','queue','adminrestaurants','dishes','users','audit','stats'] : account.role === 'customer' ? ['restaurants','cart','myorders','addresses'] : ['courier'];
  $('#nav').innerHTML = sections.map(section => {
    const {label, graphic} = screens[section];
    return `<button type="button" class="rail-action" data-section="${section}" title="${label}" aria-label="${label}">${icon(graphic)}<span class="rail-label">${label}</span></button>`;
  }).join('');
  if (account.role === 'customer') updateCartControls();
  $('#nav').querySelectorAll('button').forEach(element => { element.onclick = () => run(() => navigate(element.dataset.section)); });
  let savedSection;
  if (restoreSection) {
    try { savedSection = sessionStorage.getItem(sectionStorageKey(account)); }
    catch { /* Open the default section when storage is disabled. */ }
  }
  const menuParams = new URLSearchParams(location.search);
  if (account.role === 'customer' && menuParams.has('restaurant')) {
    await navigate('restaurants', () => restoreRestaurantMenu(menuParams));
    return;
  }
  await navigate(sections.includes(savedSection) ? savedSection : sections[0]);
}

$('#login-form').onsubmit = (event) => {
  event.preventDefault();
  submitOnce(event.currentTarget, async () => {
    const account = await api('/api/login', 'POST', formData(event.target));
    event.target.reset();
    await signedIn(account);
  });
};

$('#logout').onclick = () => run(async () => {
  await api('/api/logout', 'POST');
  setRestaurantUrl();
  showLogin();
});

const restaurantCities = (rows) => [...new Set(rows.map(row => row.city.trim()))].sort((a, b) => a.localeCompare(b, 'ru'));
const restaurantHours = ({opens_at, closes_at}) => opens_at && closes_at
  ? `Сегодня ${opens_at.slice(0, 5)}–${closes_at.slice(0, 5)}${closes_at < opens_at ? ' (+1 день)' : ''}`
  : 'Сегодня часы работы не указаны';

function setRestaurantUrl(restaurantId, filters = {}, category = '') {
  const url = new URL(location.href);
  if (restaurantId == null && !url.searchParams.has('restaurant')) return;
  for (const [key, value] of Object.entries({restaurant:restaurantId, city:filters.city, search:filters.search, category})) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

async function restoreRestaurantMenu(params) {
  const id = Number(params.get('restaurant'));
  if (!Number.isSafeInteger(id) || id < 1) return restaurants();
  const previousView = content.firstElementChild;
  const rows = await api('/api/restaurants');
  if (!session || active !== 'restaurants' || content.firstElementChild !== previousView) return;
  const restaurant = rows.find(row => row.id === id);
  if (!restaurant) return restaurants();
  const cities = restaurantCities(rows);
  const filters = {
    search: (params.get('search') ?? '').slice(0, 100),
    city: cities.includes(params.get('city')) ? params.get('city') : '',
  };
  await menu(restaurant, filters, cities, params.get('category') ?? '');
}

async function restaurants(filters = {}, cities) {
  stopMenuScroll();
  clearInterval(restaurantRefresh);
  setRestaurantUrl();
  const searchId = ++restaurantSearchId;
  const previousView = content.firstElementChild;
  const rows = await api(`/api/restaurants?${fields({...filters,include_cover:true})}`);
  if (!session || active !== 'restaurants' || searchId !== restaurantSearchId || content.firstElementChild !== previousView) return;
  cities ??= restaurantCities(rows);
  const cards = rows.map(row => {
    const isOpen = row.open_now;
    const cover = row.cover_dish_id == null
      ? `<div class="restaurant-cover restaurant-cover-placeholder" aria-hidden="true">${icon('restaurants')}</div>`
      : `<img class="restaurant-cover" src="/api/dishes/${text(row.cover_dish_id)}/image" alt="" loading="lazy" decoding="async">`;
    return `<li class="restaurant-card" data-restaurant-id="${text(row.id)}">
      ${cover}
      <div class="restaurant-card-body">
        <div class="restaurant-card-heading">
          <h2>${text(row.name)}</h2>
          <span class="restaurant-status${isOpen ? ' is-open' : ''}">${isOpen ? 'Открыт' : 'Закрыт'}</span>
        </div>
        <div class="restaurant-card-location">
          <p>${addressLabel(row)}</p>
          <p class="restaurant-hours">${text(restaurantHours(row))}</p>
        </div>
        <button type="button" class="secondary" data-menu="${text(row.id)}" aria-label="Открыть меню: ${text(row.name)}">Открыть меню</button>
      </div>
    </li>`;
  }).join('');
  const cityOptions = option('', 'Все города', filters.city ?? '') + cities.map(city => option(city, city, filters.city)).join('');
  content.innerHTML = `<h1>Рестораны</h1><form id="filters" class="toolbar">${field('Название ресторана','search',filters.search ?? '', 'type="search" maxlength="100"')}${select('Город','city',cityOptions)}<button type="submit">Найти</button>${button('Сбросить','resetrestaurants',1)}</form>
    ${cards ? `<ul class="restaurant-grid" role="list">${cards}</ul>` : '<p class="empty">Рестораны не найдены</p>'}`;
  filter((values) => restaurants(values, cities));
  $('#filters select[name="city"]').onchange = (event) => run(() => restaurants(formData(event.target.form), cities));
  clicks('resetrestaurants', () => restaurants());
  clicks('menu', (id) => menu(rows.find(row => row.id === id), filters, cities));
  const grid = content.querySelector('.restaurant-grid');
  if (grid) {
    const cardsById = new Map([...grid.children].map(card => [Number(card.dataset.restaurantId), card]));
    restaurantRefresh = setInterval(async () => {
      if (document.hidden) return;
      try {
        const updated = await api(`/api/restaurants?${fields(filters)}`);
        if (!grid.isConnected || searchId !== restaurantSearchId) return;
        const visible = updated.filter(row => cardsById.has(row.id));
        visible.forEach((row, index) => {
          const card = cardsById.get(row.id);
          const status = card.querySelector('.restaurant-status');
          const label = row.open_now ? 'Открыт' : 'Закрыт';
          if (status.textContent !== label) {
            status.textContent = label;
            status.classList.toggle('is-open', row.open_now);
          }
          const hours = card.querySelector('.restaurant-hours');
          const schedule = restaurantHours(row);
          if (hours.textContent !== schedule) hours.textContent = schedule;
          if (grid.children[index] !== card) grid.insertBefore(card, grid.children[index]);
        });
      } catch { /* Retry on the next refresh without interrupting the list. */ }
    }, 60_000);
  }
}

async function menu(restaurant, filters, cities, category = '') {
  stopMenuScroll();
  clearInterval(restaurantRefresh);
  setRestaurantUrl(restaurant.id, filters, category);
  content.innerHTML = `<section class="restaurant-menu">
    <div class="toolbar">${button('К ресторанам','back',1)}${button('Открыть корзину','gocart',1)}</div>
    <h1>${text(restaurant.name)}</h1>
    <div class="toolbar menu-category" hidden></div>
    <div class="menu-items"><p class="muted">Загрузка…</p></div>
    <div class="menu-pagination" aria-live="polite">
      <button type="button" class="secondary" hidden>Загрузить ещё</button>
    </div>
    <button type="button" class="cart-shortcut" data-cartshortcut="1" hidden><span></span>${icon('cart')}</button>
  </section>`;
  updateCartControls();
  window.scrollTo({top:0});
  const view = $('.restaurant-menu');
  const categoryFilter = view.querySelector('.menu-category');
  const items = view.querySelector('.menu-items');
  const loadButton = view.querySelector('.menu-pagination button');
  const dishes = new Map();
  let nextPage = 1;
  let hasNext = true;
  let loading = false;
  let generation = 0;
  let observer;

  clicks('back', () => restaurants(filters, cities));
  clicks('gocart', () => navigate('cart'));
  clicks('cartshortcut', async () => {
    await navigate('cart');
    if (active === 'cart') window.scrollTo({top:0});
  });
  items.onclick = (event) => {
    const target = event.target.closest('[data-add]');
    if (!target) return;
    const id = Number(target.dataset.add);
    if (cart.restaurant && cart.restaurant.id !== restaurant.id && !window.confirm('Заменить блюда из другого ресторана?')) return;
    if (cart.restaurant?.id !== restaurant.id) cart = {restaurant, items:new Map()};
    const existing = cart.items.get(id);
    const dish = dishes.get(id);
    cart.items.set(id, {...dish, quantity:Math.min(99, (existing?.quantity ?? 0) + 1)});
    saveCart();
    notify(`${dish.dish_name} · в корзине ${cart.items.get(id).quantity}`);
  };

  async function loadPage() {
    if (loading || !hasNext) return;
    const request = generation;
    loading = true;
    observer?.unobserve(loadButton);
    loadButton.disabled = true;
    loadButton.textContent = 'Загрузка…';
    try {
      const query = fields({page:nextPage, category_id:category});
      const result = await api(`/restaurants/${restaurant.id}/menu?${query}`);
      if (request !== generation || !view.isConnected || active !== 'restaurants' || !session) return;
      const rows = [];
      if (result.page === nextPage) {
        for (const dish of result.items) {
          if (dishes.has(dish.dish_id)) continue;
          dishes.set(dish.dish_id, dish);
          rows.push([`<div class="dish-cell">${dishPhoto(dish)}<div><strong>${text(dish.dish_name)}</strong><br><small>${text(dish.description)}</small></div></div>`,
            text(dish.category_name), money(dish.price), button('Добавить', 'add', dish.dish_id)]);
        }
      }
      if (nextPage === 1) items.innerHTML = rows.length ? table(['Блюдо', 'Категория', 'Цена', ''], rows) : '<p class="empty">В меню пока нет доступных блюд</p>';
      else if (rows.length) items.querySelector('tbody').insertAdjacentHTML('beforeend', tableRows(rows));
      hasNext = result.page === nextPage && result.has_next;
      nextPage++;
      loadButton.hidden = !hasNext;
      loadButton.textContent = 'Загрузить ещё';
      if (hasNext) observer?.observe(loadButton);
    } catch (error) {
      if (request !== generation || !view.isConnected) return;
      loadButton.hidden = false;
      loadButton.textContent = 'Повторить загрузку';
      throw error;
    } finally {
      if (request === generation) {
        loading = false;
        loadButton.disabled = false;
      }
    }
  }

  if ('IntersectionObserver' in window) {
    observer = new IntersectionObserver((entries) => {
      if (view.isConnected && entries.some(entry => entry.isIntersecting)) run(loadPage);
    });
    menuObserver = observer;
  }
  loadButton.onclick = () => run(loadPage);
  const categories = await api(`/restaurants/${restaurant.id}/menu/categories`);
  if (!view.isConnected || active !== 'restaurants' || !session) return;
  if (!categories.some(item => String(item.id) === category)) {
    category = '';
    setRestaurantUrl(restaurant.id, filters);
  }
  if (categories.length) {
    categoryFilter.innerHTML = select('Категория', 'category_id',
      option('', 'Все категории', category) + categories.map(item => option(item.id, item.name, category)).join(''));
    categoryFilter.hidden = false;
    categoryFilter.querySelector('select').onchange = (event) => {
      category = event.target.value;
      setRestaurantUrl(restaurant.id, filters, category);
      generation++;
      nextPage = 1;
      hasNext = true;
      loading = false;
      dishes.clear();
      loadButton.hidden = true;
      items.innerHTML = '<p class="muted">Загрузка…</p>';
      run(loadPage);
    };
  }
  await loadPage();
}

const addressLabel = ({city, street, house_number, apartment}) => text([city, street, house_number, apartment && `кв. ${apartment}`].filter(Boolean).join(', '));

async function renderCart() {
  content.innerHTML = '<h1>Корзина</h1>';
  if (!cart.items.size) { content.innerHTML += '<p class="empty">Корзина пуста</p>'; return; }
  const view = content.firstElementChild;
  const restaurantId = cart.restaurant.id;
  const [addresses, delivery] = await Promise.all([
    api('/api/addresses'), api(`/api/restaurants/${restaurantId}/delivery-options`),
  ]);
  if (active !== 'cart' || !view.isConnected) return;
  const items = [...cart.items.values()];
  content.innerHTML += `<h2>${text(cart.restaurant.name)}</h2>` + table(['Блюдо', 'Количество', 'Сумма', ''], items.map(item => [text(item.dish_name), `${button('−','less',item.dish_id)} ${item.quantity} ${button('+','more',item.dish_id)}`, money(item.price * item.quantity), button('Удалить','remove',item.dish_id)]));
  content.innerHTML += `<p class="cart-total">Итого ${money(cartTotal())}</p>`;
  const nextDay = delivery.earliest_slot?.slice(0, 10);
  if (!delivery.can_order_now && !nextDay) {
    content.innerHTML += '<p class="empty">Ресторан сейчас не принимает заказы. Доступного времени доставки пока нет.</p>';
  } else if (addresses.length) {
    const draft = cart.checkout ?? {};
    const minDay = delivery.can_order_now ? delivery.today : nextDay;
    const selectedDay = draft.delivery_day && draft.delivery_day >= minDay ? draft.delivery_day
      : delivery.can_order_now ? '' : nextDay;
    const deliveryHint = delivery.can_order_now ? 'Оставь дату пустой для доставки как можно скорее.'
      : 'Ресторан закрыт. Можно оформить заказ на ближайшее доступное время.';
    const addressOptions = addresses.map(address => option(address.id, [address.city,address.street,address.house_number,address.apartment && `кв. ${address.apartment}`].filter(Boolean).join(', '), draft.address_id)).join('');
    content.innerHTML += `<form id="checkout" class="checkout-form" autocomplete="off">
      ${select('Адрес доставки','address_id',addressOptions)}
      <div class="delivery-schedule">
        <label>Дата доставки <small>${deliveryHint}</small>
          <input type="date" name="delivery_day" min="${text(minDay)}" value="${text(selectedDay)}" ${delivery.can_order_now ? '' : 'required'}>
        </label>
        <label>Время доставки <small>По Минску</small><select name="scheduled_for" disabled></select></label>
        <small class="schedule-message" role="status"></small>
      </div>
      <label>Способ оплаты<select name="payment_method" required>
        ${option('','Выбери способ',draft.payment_method ?? '')}${Object.entries(paymentMethods).map(([key,label]) => option(key,label,draft.payment_method)).join('')}
      </select><small id="payment-note" ${draft.payment_method === 'ONLINE' ? '' : 'hidden'}>В учебном приложении онлайн-оплата не списывает деньги.</small></label>
      <label>Комментарий к заказу <small>Необязательно</small><textarea name="comment" maxlength="500" rows="3">${text(draft.comment ?? '')}</textarea></label>
      <div><button type="submit">Оформить заказ</button></div>
    </form>`;
    const checkout = $('#checkout');
    const dayInput = checkout.elements.delivery_day;
    checkout.oninput = () => { cart.checkout = formData(checkout); };
    checkout.elements.payment_method.onchange = event => { $('#payment-note').hidden = event.target.value !== 'ONLINE'; };
    dayInput.onchange = () => {
      cart.checkout = {...formData(checkout), scheduled_for:''};
      run(() => fillDeliverySlots(checkout, restaurantId, '', !delivery.can_order_now));
    };
    checkout.onsubmit = (event) => {
      event.preventDefault();
      submitOnce(event.currentTarget, async () => {
        const data = formData(event.target);
        if ((!delivery.can_order_now || data.delivery_day) && !data.scheduled_for) {
          throw new Error('Выбери доступное время доставки');
        }
        const order = await api('/api/orders', 'POST', {
          restaurant_id:restaurantId, address_id:Number(data.address_id),
          items:items.map(item => ({dish_id:item.dish_id, quantity:item.quantity})),
          scheduled_for:data.scheduled_for || null, comment:data.comment.trim() || null, payment_method:data.payment_method,
        });
        cart = {restaurant:null, items:new Map()};
        saveCart();
        notify(`Заказ №${order.id} оформлен`);
        await navigate('myorders');
      });
    };
    const selectedSlot = draft.delivery_day === selectedDay ? draft.scheduled_for : '';
    run(() => fillDeliverySlots(checkout, restaurantId, selectedSlot, !delivery.can_order_now));
  } else {
    content.innerHTML += `<p>Для оформления заказа добавь адрес доставки.</p>${button('Мои адреса','addresspage',1,true)}`;
    clicks('addresspage', () => navigate('addresses'));
  }
  clicks('remove', (id) => { cart.items.delete(id); saveCart(); return renderCart(); });
  for (const [action, change] of [['less',-1],['more',1]]) clicks(action, (id) => {
    const item = cart.items.get(id);
    item.quantity = Math.min(99, item.quantity + change);
    if (item.quantity < 1) cart.items.delete(id);
    saveCart();
    return renderCart();
  });
}

async function fillDeliverySlots(form, restaurantId, selected = '', selectFirst = false) {
  const day = form.elements.delivery_day.value;
  const choices = form.elements.scheduled_for;
  const message = form.querySelector('.schedule-message');
  choices.disabled = true;
  choices.innerHTML = option('', day ? 'Выбери время' : 'Как можно скорее', '');
  message.textContent = day ? 'Загрузка времени…' : '';
  if (!day) return;
  const slots = await api(`/api/restaurants/${restaurantId}/delivery-slots?${fields({day})}`);
  if (!form.isConnected || day !== form.elements.delivery_day.value) return;
  const selectedSlot = slots.includes(selected) ? selected : selectFirst ? slots[0] : '';
  choices.innerHTML += slots.map(slot => option(slot,slot.slice(11,16),selectedSlot)).join('');
  choices.disabled = slots.length === 0;
  message.textContent = slots.length ? '' : 'На эту дату нет доступного времени доставки.';
}

async function addresses() {
  const rows = await api('/api/addresses');
  if (active !== 'addresses') return;
  content.innerHTML = `<h1>Мои адреса</h1><div class="toolbar">${button('Добавить адрес','newaddress',1,true)}</div>` + table(['Адрес доставки'], rows.map(row => [addressLabel(row)]));
  clicks('newaddress', () => edit('Добавить адрес', field('Город','city','','required maxlength="100"') + field('Улица','street','','required maxlength="100"') + field('Дом','house_number','','required maxlength="10"') + field('Квартира','apartment','','maxlength="10"'), async (values) => {
    await api('/api/addresses', 'POST', values);
    await addresses();
    notify('Адрес сохранён');
  }));
}

const paymentCell = (order) => order.payment_method ? `${text(paymentMethods[order.payment_method] ?? order.payment_method)}<br><small>${text(paymentStatuses[order.payment_status] ?? order.payment_status)}</small>` : '—';
const orderCells = (order) => [text(order.id), text(order.restaurant_name), timestamp(order.created_at), tag(order.status), money(order.total_amount), paymentCell(order), order.scheduled_for ? timestamp(order.scheduled_for) : 'Как можно скорее', `<span class="order-comment">${text(order.comment)}</span>`];
const orderHeads = ['Заказ', 'Ресторан', 'Создан', 'Статус', 'Сумма', 'Оплата', 'Время доставки', 'Комментарий'];
function pagination(result, changePage) {
  if (result.total_pages < 2) return;
  content.insertAdjacentHTML('beforeend', `<nav class="pagination" aria-label="Страницы результатов">
    ${result.page > 1 ? button('Назад','resultpage',result.page - 1) : ''}
    <span>Страница ${result.page} из ${result.total_pages}</span>
    ${result.has_next ? button('Дальше','resultpage',result.page + 1) : ''}
    <form class="page-jump">
      <input type="number" aria-label="Номер страницы" name="page" min="1" max="${result.total_pages}" value="${result.page}" required>
      <button type="submit" class="secondary">Перейти</button>
    </form>
  </nav>`);
  const goToPage = async (page) => {
    if (page === result.page) return;
    await changePage(page);
    window.scrollTo({top:0});
  };
  clicks('resultpage', goToPage);
  const jump = content.querySelector('.page-jump');
  jump.onsubmit = (event) => {
    event.preventDefault();
    submitOnce(jump, () => goToPage(jump.elements.namedItem('page').valueAsNumber));
  };
}

async function myOrders(page = 1) {
  const result = await api(`/api/orders?${fields({page})}`);
  if (active !== 'myorders') return;
  content.innerHTML = '<h1>Мои заказы</h1>' + table(orderHeads, result.items.map(orderCells));
  pagination(result, myOrders);
}

const orderNextActions = {
  CREATED: {status:'CONFIRMED', label:'Подтвердить заказ'},
  CONFIRMED: {status:'PREPARING', label:'Начать готовить'},
  PREPARING: {status:'READY', label:'Отметить готовым'},
  DELIVERING: {status:'COMPLETED', label:'Завершить доставку'},
};
const cancellableOrderStatuses = new Set(['CREATED','CONFIRMED','PREPARING','READY']);

function showOrderActions(order, reload) {
  const next = orderNextActions[order.status];
  const canCancel = cancellableOrderStatuses.has(order.status);
  const title = `Заказ №${order.id}`;
  const summary = `<div class="order-summary">
    <div class="order-summary-heading"><strong>${text(order.restaurant_name)}</strong>${tag(order.status)}</div>
    <dl>
      <div><dt>Доставка</dt><dd>${order.scheduled_for ? timestamp(order.scheduled_for) : 'Как можно скорее'}</dd></div>
      <div><dt>Сумма заказа</dt><dd>${money(order.total_amount)}</dd></div>
    </dl>
  </div>`;
  const changeStatus = async (status) => {
    await api(`/api/admin/orders/${order.id}`, 'PATCH', {status});
    await reload();
    notify(status === 'CANCELLED' ? 'Заказ отменён' : 'Статус изменён');
  };
  const confirmCancellation = () => {
    if (dialog.open) dialog.close();
    edit(title, `${summary}<p class="order-cancellation-copy">Отменить этот заказ?</p>`,
      () => changeStatus('CANCELLED'), 'Подтвердить отмену', 'order');
  };
  if (!next) {
    if (canCancel) confirmCancellation();
    return;
  }
  edit(title, summary, () => changeStatus(next.status), next.label, 'order');
  const close = editor.querySelector('#cancel-editor');
  close.textContent = '×';
  close.classList.add('order-dialog-close');
  close.setAttribute('aria-label', 'Закрыть');
  if (canCancel) {
    editor.querySelector('.actions').insertAdjacentHTML('beforeend',
      '<button type="button" class="secondary order-cancel-action">Отменить заказ</button>');
    editor.querySelector('.order-cancel-action').onclick = () => {
      if (!editor.querySelector('[type=submit]').disabled) confirmCancellation();
    };
  }
}

async function adminOrders(filters = {}, page = 1) {
  const result = await api(`/api/admin/orders?${fields({...filters,page})}`);
  const rows = result.items;
  if (active !== 'adminorders') return;
  const choices = option('', 'Все статусы', filters.status ?? '') + Object.keys(statusNames).slice(0,7).map(id => option(id,statusNames[id],filters.status)).join('');
  content.innerHTML = `<h1>Заказы</h1><form id="filters" class="toolbar">${field('Номер заказа','order_id',filters.order_id ?? '', 'type="number" min="1"')}${select('Статус','status',choices)}<button type="submit">Найти</button></form>` + table([...orderHeads, 'Действие'], rows.map(row => {
    const action = orderNextActions[row.status] ? 'Изменить статус'
      : cancellableOrderStatuses.has(row.status) ? 'Отменить заказ' : '';
    return [...orderCells(row), action ? button(action,'editorder',row.id) : '—'];
  }));
  filter(adminOrders);
  pagination(result, (next) => adminOrders(filters,next));
  clicks('editorder', (id) => {
    showOrderActions(rows.find(row => row.id === id), () => adminOrders(filters,result.page));
  });
}

function filter(callback) {
  $('#filters').onsubmit = (event) => { event.preventDefault(); submitOnce(event.currentTarget, () => callback(formData(event.target))); };
}

async function queue(filters = {}) {
  const sortOptions = {scheduled:'По времени доставки', number_asc:'Номер по возрастанию', number_desc:'Номер по убыванию'};
  const [rows,couriers] = await Promise.all([api(`/api/admin/queue?${fields(filters)}`),api('/api/admin/couriers')]);
  if (active !== 'queue') return;
  content.innerHTML = `<h1>К назначению</h1><form id="filters" class="toolbar">
    ${field('Номер заказа','order_id',filters.order_id ?? '', 'type="number" min="1" max="2147483647"')}
    ${select('Сортировка','sort',Object.entries(sortOptions).map(([key,label]) => option(key,label,filters.sort ?? 'scheduled')).join(''))}
    <button type="submit">Применить</button>${button('Сбросить','resetqueue',1)}
  </form>` + (filters.order_id && !rows.length ? '<p class="empty">Этот заказ сейчас не в очереди назначения</p>' : table(['Заказ','Ресторан','Адрес доставки','Ко времени','Сумма','Действие'], rows.map(row => [text(row.order_id),text(row.restaurant_name),addressLabel(row),timestamp(row.scheduled_for),money(row.total_amount),couriers.length ? button('Назначить','assign',row.order_id,true) : 'Нет свободных курьеров'])));
  filter(queue);
  clicks('resetqueue', () => queue());
  const queueForm = $('#filters');
  clicks('assign', async (id) => {
    const candidates = await api(`/api/admin/couriers?${fields({order_id:id})}`);
    if (active !== 'queue' || !queueForm.isConnected) return;
    if (!candidates.length) {
      await queue(filters);
      notify('Свободных курьеров сейчас нет', true);
      return;
    }
    const options = candidates.map(courier =>
      option(courier.id, `${courier.name} · ${transportNames[courier.transport] ?? courier.transport}`)
    ).join('');
    edit(`Назначить курьера · заказ №${id}`, select('Свободный курьер','courier_id',options), async (data) => {
      await api(`/api/admin/queue/${id}/assign`,'POST',{courier_id:Number(data.courier_id)});
      await queue(filters);
      notify('Курьер назначен');
    }, 'Назначить');
  });
}

async function adminDishes(filters = {}) {
  const [locations,categories] = await Promise.all([api('/api/restaurants'),api('/api/admin/categories')]);
  if (active !== 'dishes') return;
  if (!locations.length) { content.innerHTML = '<h1>Блюда</h1><p class="empty">Рестораны не найдены</p>'; return; }
  filters = {restaurant_id:locations[0].id, search:'', ...filters};
  const rows = await api(`/api/admin/dishes?${fields(filters)}`);
  if (active !== 'dishes') return;
  content.innerHTML = `<h1>Блюда</h1><form id="filters" class="toolbar">${select('Ресторан','restaurant_id',locations.map(row=>option(row.id,row.name,filters.restaurant_id)).join(''))}${field('Название блюда','search',filters.search)}<button type="submit">Найти</button>${button('Добавить блюдо','newdish',1,true)}</form>` + table(['Блюдо','Категория','Цена','Доступность','Действия'], rows.map(row => [`<div class="dish-cell">${dishPhoto(row)}${text(row.dish_name)}</div>`,text(row.category_name),money(row.price),row.is_available ? 'Доступно' : 'Недоступно', `<div class="actions">${button('Изменить','editdish',row.dish_id)}${button('Удалить','deletedish',row.dish_id)}</div>`]));
  filter(adminDishes);
  const dishForm = (row) => edit(row ? 'Изменить блюдо' : 'Добавить блюдо',
    select('Ресторан','restaurant_id',locations.map(location=>option(location.id,location.name,row?.restaurant_id ?? filters.restaurant_id)).join('')) +
    select('Категория','category_id',categories.map(category=>option(category.id,category.name,row?.category_id)).join('')) +
    field('Название','name',row?.dish_name,'required maxlength="100"') +
    `<label>Описание<textarea name="description" maxlength="1000">${text(row?.description ?? '')}</textarea></label>` +
    field('Цена, BYN','price',row?.price,'required type="number" min="0.01" step="0.01"') +
    `<label class="check-label"><input type="checkbox" name="is_available" ${row?.is_available !== false ? 'checked' : ''}> Доступно</label>` +
    `<section class="photo-field"><label>Фото блюда <small>Необязательно, JPEG / PNG / WEBP до 2 МБ</small><input type="file" name="dish_photo" accept="image/jpeg,image/png,image/webp"></label>${row?.has_image ? `${dishPhoto(row)}<label class="check-label"><input type="checkbox" name="remove_image"> Удалить текущее фото</label>` : ''}</section>`, async (values) => {
      const {dish_photo, remove_image, ...data} = values;
      const image_base64 = dish_photo?.size ? await readPhoto(dish_photo) : null;
      await api(row ? `/api/admin/dishes/${row.dish_id}` : '/api/admin/dishes', row ? 'PUT' : 'POST', {...data, restaurant_id:Number(values.restaurant_id), category_id:Number(values.category_id), is_available:values.is_available === 'on', image_base64, remove_image:remove_image === 'on'});
      await adminDishes({...filters,restaurant_id:values.restaurant_id,search:''});
      notify('Блюдо сохранено');
    }, 'Сохранить', 'drawer');
  clicks('newdish', () => dishForm(null));
  clicks('editdish', (id) => dishForm(rows.find(row=>row.dish_id === id)));
  clicks('deletedish', (id) => edit('Удалить блюдо?', `<p>${text(rows.find(row=>row.dish_id === id).dish_name)}</p>`, async () => {
    await api(`/api/admin/dishes/${id}`,'DELETE'); await adminDishes(filters); notify('Блюдо удалено');
  }, 'Удалить'));
}

function dishPhoto(dish) {
  return dish.has_image ? `<img class="dish-photo" src="/api/dishes/${dish.dish_id}/image" alt="" loading="lazy">` : '';
}

function readPhoto(file) {
  if (file.size > 2 * 1024 * 1024) throw new Error('Максимальный размер фотографии 2 МБ');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',', 2)[1]);
    reader.onerror = () => reject(new Error('Не удалось прочитать фотографию'));
    reader.readAsDataURL(file);
  });
}

async function adminUsers(filters = {}, page = 1) {
  const [roles,result] = await Promise.all([api('/api/admin/roles'), api(`/api/admin/users?${fields({...filters,page})}`)]);
  const rows = result.items;
  if (active !== 'users') return;
  const roleOptions = (selected) => roles.map(row => option(row.id,roleNames[row.name] ?? row.name,selected)).join('');
  const actions = (row) => {
    const profile = button('Профиль','viewuser',row.account_id);
    const canEdit = row.login !== session.login && row.status !== 'DELETED';
    return `<div class="user-actions">${profile}${canEdit ? button('Изменить','edituser',row.account_id) + button('Удалить','deleteuser',row.account_id) : ''}</div>`;
  };
  const userRows = rows.map(row => {
    const availability = row.role_name === 'courier' && row.availability_status
      ? `<small class="user-availability">${text(availabilityNames[row.availability_status])}</small>` : '';
    return [text(row.login), text(roleNames[row.role_name] ?? row.role_name) + availability,
      tag(row.status), text(row.email), text(row.phone), actions(row)];
  });
  content.innerHTML = `<h1>Пользователи</h1><form id="filters" class="toolbar">${field('Точный логин','login',filters.login ?? '')}${select('Роль','role_id',option('','Все роли',filters.role_id ?? '') + roleOptions(filters.role_id))}<button type="submit">Найти</button>${button('Добавить пользователя','newuser',1,true)}</form>
    <div class="users-table">${table(['Логин','Роль','Аккаунт','Email','Телефон','Действия'], userRows)}</div>`;
  filter(adminUsers);
  pagination(result, (next) => adminUsers(filters,next));
  clicks('viewuser', userDetails);
  const userForm = async (row) => {
    const profiles = row ? await api(`/api/admin/users/${row.account_id}`) : {};
    edit(row ? `Изменить ${row.login}` : 'Добавить пользователя',
      (row ? '' : field('Логин','login','','required maxlength="50"') + field('Пароль','password','','required minlength="8" maxlength="256" type="password" autocomplete="new-password"')) +
      field('Email','email',row?.email,'required type="email" maxlength="254"') + field('Телефон','phone',row?.phone,'required maxlength="15"') +
      select('Роль','role_id',roleOptions(row?.role_id ?? roles.find(role=>role.name === 'customer')?.id)) +
      '<div class="profile-fields" id="profile-fields"></div>' +
      (row ? select('Статус аккаунта','status',option('ACTIVE','Активен',row.status)+option('BLOCKED','Заблокирован',row.status)) : ''), async (data) => {
        await api(row ? `/api/admin/users/${row.account_id}` : '/api/admin/users', row ? 'PUT' : 'POST', {...data,role_id:Number(data.role_id)});
        await adminUsers(row ? filters : {login:data.login}, row ? result.page : 1);
        notify('Учётная запись сохранена');
      });
    const roleSelect = editor.elements.role_id;
    let displayedRole;
    const container = $('#profile-fields');
    const renderProfile = () => {
      if (displayedRole && container.childElementCount) {
        profiles[displayedRole] = Object.fromEntries([...container.querySelectorAll('input, select')].map(input => [input.name, input.value]));
      }
      displayedRole = roles.find(role => role.id === Number(roleSelect.value))?.name;
      if (!['customer','courier'].includes(displayedRole)) { container.replaceChildren(); return; }
      const profile = profiles[displayedRole] ?? {};
      container.innerHTML = field('Фамилия','last_name',profile.last_name,'required maxlength="100"') +
        field('Имя','first_name',profile.first_name,'maxlength="100"') + field('Отчество','patronymic',profile.patronymic,'maxlength="100"');
      if (displayedRole === 'courier') {
        container.innerHTML += select('Способ доставки','transport', option('','Выберите способ',profile.transport ?? '') + Object.entries(transportNames).map(([value,label]) => option(value,label,profile.transport)).join(''));
        editor.elements.transport.required = true;
      }
    };
    roleSelect.addEventListener('change', renderProfile);
    renderProfile();
  };
  clicks('newuser', () => userForm(null));
  clicks('edituser', (id) => userForm(rows.find(row=>row.account_id === id)));
  clicks('deleteuser', (id) => edit('Удалить учётную запись?', `<p>${text(rows.find(row=>row.account_id === id).login)} потеряет доступ. Заказы и история действий сохранятся.</p>`, async () => {
    await api(`/api/admin/users/${id}`,'DELETE'); await adminUsers(filters,result.page); notify('Учётная запись удалена');
  }, 'Удалить'));
}

const deliveryStatusNames = {ASSIGNED:'Назначен', PICKED_UP:'Забран', IN_TRANSIT:'В пути', DELIVERED:'Доставлен', CANCELLED:'Отменён'};
const availabilityTag = (status) => status ? `<span class="tag">${text(availabilityNames[status] ?? status)}</span>` : '—';

function courierSections(deliveries) {
  const activeRows = deliveries.active_orders.map(order => [
    text(order.order_id), text(order.restaurant_name), text(deliveryStatusNames[order.delivery_status]), timestamp(order.assigned_at),
  ]);
  const recentRows = deliveries.recent_deliveries.map(order => [
    text(order.order_id), text(order.restaurant_name), text(deliveryStatusNames[order.delivery_status]), timestamp(order.delivered_at ?? order.assigned_at),
  ]);
  return `<p class="profile-summary">Выполнено доставок <strong>${text(deliveries.completed_count)}</strong></p>
    <details class="courier-section" open>
      <summary>Активные заказы (${activeRows.length})</summary>
      ${activeRows.length ? table(['№','Ресторан','Статус','Назначен'], activeRows) : '<p class="empty">Активных заказов пока нет</p>'}
    </details>
    <details class="courier-section">
      <summary>Последние доставки</summary>
      ${recentRows.length ? table(['№','Ресторан','Статус','Дата'], recentRows) : '<p class="empty">История доставок пока пуста</p>'}
    </details>`;
}

async function courierProfile() {
  const {courier, deliveries} = await api('/api/courier/profile');
  if (active !== 'courier') return;
  const name = [courier.last_name, courier.first_name, courier.patronymic].filter(Boolean).join(' ');
  const status = courier.availability_status;
  const next = status === 'OFFLINE' ? 'AVAILABLE' : 'OFFLINE';
  const label = next === 'AVAILABLE' ? 'Выйти на линию' : 'Уйти с линии';
  content.innerHTML = `<div class="courier-profile">
    <h1>Профиль курьера</h1>
    <div class="courier-profile-card">
      <div class="courier-profile-identity">
        <p>${text(name)}</p>
        ${availabilityTag(status)}
      </div>
      ${status === 'BUSY' ? '' : button(label,'availability',1)}
    </div>
    ${courierSections(deliveries)}
  </div>`;
  clicks('availability', async () => {
    await api('/api/courier/availability','PATCH',{status:next});
    await courierProfile();
    $('.courier-profile-card [data-availability]')?.focus();
  });
}

async function userDetails(id) {
  const {account, customer, courier, addresses, order_totals:totals, recent_orders:recent, courier_deliveries:deliveries} = await api(`/api/admin/users/${id}`);
  const profile = account.role_name === 'courier' ? courier : customer;
  const name = profile && [profile.last_name,profile.first_name,profile.patronymic].filter(Boolean).join(' ');
  const details = [
    ['ФИО',text(name || '—')], ['Роль',text(roleNames[account.role_name] ?? account.role_name)],
    ['Статус аккаунта',tag(account.status)], ['Телефон',text(account.phone)], ['Email',text(account.email)],
    ['Дата регистрации',timestamp(account.registered_at)],
  ];
  if (account.role_name === 'courier' && courier) {
    details.push(['Доступность курьера',availabilityTag(courier.availability_status)],
      ['Способ доставки',text(transportNames[courier.transport] ?? courier.transport)]);
  }
  let body = `<dl class="profile-details">${details.map(([label,value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
  if (totals) {
    body += `<section class="profile-summary"><h3>Заказы клиента</h3><p>Всего ${text(totals.order_count)} · ${money(totals.order_total)}<br>Завершено ${text(totals.completed_count)} · ${money(totals.completed_total)}</p></section>`;
    body += `<section><h3>Адреса доставки</h3>${addresses.length ? `<ul class="profile-addresses">${addresses.map(address => `<li>${addressLabel(address)}${address.comment ? `<br><small>${text(address.comment)}</small>` : ''}</li>`).join('')}</ul>` : '<p>Адресов пока нет</p>'}</section>`;
    body += `<section><h3>Последние заказы</h3>${table(['№','Ресторан','Статус','Сумма'], recent.map(order => [text(order.id),text(order.restaurant_name),tag(order.status),money(order.total_amount)]))}</section>`;
  }
  if (deliveries) body += courierSections(deliveries);
  showDetails(`Профиль · ${account.login}`, body);
}

async function auditLog(filters = {}, page = 1) {
  const result = await api(`/api/admin/audit?${fields({...filters,page})}`);
  const rows = result.items;
  if (active !== 'audit') return;
  const actions = option('','Все действия',filters.action ?? '') + Object.entries(actionNames).map(([key,label])=>option(key,label,filters.action)).join('');
  content.innerHTML = `<h1>Журнал действий</h1><form id="filters" class="toolbar">${field('Логин','login',filters.login ?? '')}${field('Дата с','date_from',filters.date_from ?? '', 'type="date"')}${field('Дата по','date_to',filters.date_to ?? '', 'type="date"')}${select('Действие','action',actions)}<button type="submit">Применить</button>${button('Сбросить','reset',1)}</form>` + table(['Дата и время','Пользователь','Действие','Объект','Описание'], rows.map(row=>[timestamp(row.occurred_at),text(row.login),text(actionNames[row.action_type] ?? row.action_type),text([row.object_type,row.object_id].filter(item=>item != null).join(' ') || '—'),text(row.description)]));
  filter(auditLog);
  pagination(result, (next) => auditLog(filters,next));
  clicks('reset', () => auditLog());
}

const weekdays = ['Понедельник','Вторник','Среда','Четверг','Пятница','Суббота','Воскресенье'];

async function adminRestaurants(filters = {}) {
  const rows = await api(`/api/restaurants?${fields(filters)}`);
  if (active !== 'adminrestaurants') return;
  content.innerHTML = `<h1>Рестораны</h1><form id="filters" class="toolbar">
    ${field('Название ресторана','search',filters.search ?? '', 'type="search" maxlength="100"')}
    <button type="submit">Найти</button>${button('Сбросить','resetrestaurants',1)}
  </form>` + table(['Ресторан','Адрес','Приём заказов','Сейчас','Действие'], rows.map(row => [
    text(row.name), addressLabel(row), row.status === 'OPEN' ? 'Включён' : 'Отключён',
    row.open_now ? 'Открыт' : 'Закрыт', button('Управлять','managerestaurant',row.id),
  ]));
  filter(adminRestaurants);
  clicks('resetrestaurants', () => adminRestaurants());
  clicks('managerestaurant', (id) => restaurantSettings(id, filters));
}

async function restaurantSettings(id, filters) {
  const {restaurant, hours, stats: totals} = await api(`/api/admin/restaurants/${id}`);
  if (active !== 'adminrestaurants') return;
  const schedule = new Map(hours.map(entry => [entry.weekday, entry]));
  const statusOptions = option('OPEN','Приём включён',restaurant.status) + option('CLOSED','Приём отключён',restaurant.status);
  const timeInput = (name, label, value, disabled) => {
    const minutePrecision = /^\d{2}:\d{2}(:00)?$/.test(value);
    return `<input type="time" name="${name}" aria-label="${text(label)}" value="${text(minutePrecision ? value.slice(0,5) : value)}" step="${minutePrecision ? '60' : 'any'}" required ${disabled ? 'disabled' : ''}>`;
  };
  const hourRows = weekdays.map((name, index) => {
    const day = index + 1;
    const entry = schedule.get(day);
    return `<div class="restaurant-hours-row">
      <label class="check-label"><input type="checkbox" name="working_${day}" ${entry ? 'checked' : ''}> ${name}</label>
      ${timeInput(`opens_${day}`, `${name}, открытие`, entry?.opens_at ?? '09:00', !entry)}
      ${timeInput(`closes_${day}`, `${name}, закрытие`, entry?.closes_at ?? '22:00', !entry)}
    </div>`;
  }).join('');
  const statistics = totals
    ? `<dl class="profile-details">
      <div><dt>Завершённые заказы</dt><dd>${text(totals.completed_orders)}</dd></div>
      <div><dt>Общая сумма</dt><dd>${money(totals.total_amount)}</dd></div>
      <div><dt>Средний чек</dt><dd>${totals.average_amount == null ? '—' : money(totals.average_amount)}</dd></div>
    </dl>` : '<p>Статистика появится после обновления в разделе «Статистика».</p>';
  edit(restaurant.name, `
    <p class="muted restaurant-settings-address">${addressLabel(restaurant)}</p>
    ${select('Приём заказов','status',statusOptions)}
    <fieldset class="restaurant-settings-hours">
      <legend>Часы работы</legend>
      <div class="restaurant-hours-row restaurant-hours-head" aria-hidden="true"><span>Рабочий день</span><span>Открытие</span><span>Закрытие</span></div>
      ${hourRows}
      <small>Если закрытие раньше открытия, смена заканчивается на следующий день.</small>
    </fieldset>
    <section class="profile-summary"><h3>Статистика ресторана</h3>${statistics}</section>`,
    async (data) => {
      const hours = weekdays.flatMap((_, index) => {
        const day = index + 1;
        return data[`working_${day}`] ? [{weekday:day, opens_at:data[`opens_${day}`], closes_at:data[`closes_${day}`]}] : [];
      });
      await api(`/api/admin/restaurants/${id}`,'PUT',{status:data.status,hours});
      await adminRestaurants(filters);
      notify('Настройки ресторана сохранены');
    }, 'Сохранить', 'drawer');
  editor.querySelectorAll('.restaurant-hours-row input[type=checkbox]').forEach(checkbox => {
    checkbox.onchange = () => checkbox.closest('.restaurant-hours-row').querySelectorAll('input[type=time]').forEach(input => {
      input.disabled = !checkbox.checked;
    });
  });
}

async function stats() {
  const rows = await api('/api/admin/stats');
  if (active !== 'stats') return;
  content.innerHTML = `<h1>Статистика ресторанов</h1><div class="toolbar"><form id="refresh-stats"><button type="submit">Обновить статистику</button></form></div>` + table(['Ресторан','Завершённые заказы','Общая сумма','Средний чек'], rows.map(row=>[text(row.restaurant_name),text(row.completed_orders),money(row.total_amount),row.average_amount == null ? '—' : money(row.average_amount)]));
  $('#refresh-stats').onsubmit = (event) => { event.preventDefault(); submitOnce(event.currentTarget, async () => { await api('/api/admin/stats/refresh','POST'); await stats(); notify('Статистика обновлена'); }); };
}

const screens = {
  restaurants:{label:'Рестораны',graphic:'restaurants',render:restaurants}, cart:{label:'Корзина',graphic:'cart',render:renderCart}, myorders:{label:'Мои заказы',graphic:'orders',render:myOrders}, addresses:{label:'Мои адреса',graphic:'address',render:addresses},
  adminorders:{label:'Заказы',graphic:'orders',render:adminOrders}, queue:{label:'К назначению',graphic:'queue',render:queue}, adminrestaurants:{label:'Рестораны',graphic:'restaurants',render:adminRestaurants}, dishes:{label:'Блюда',graphic:'dishes',render:adminDishes}, users:{label:'Пользователи',graphic:'users',render:adminUsers}, audit:{label:'Журнал действий',graphic:'audit',render:auditLog}, stats:{label:'Статистика',graphic:'stats',render:stats},
  courier:{label:'Профиль',graphic:'profile',render:courierProfile},
};

run(async () => {
  try { await signedIn(await api('/api/me'), {restoreSection:true}); }
  catch (error) { if (error.status === 401) showLogin(); else throw error; }
});
