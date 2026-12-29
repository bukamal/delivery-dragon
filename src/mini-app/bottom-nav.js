// Shared customer bottom navigation
(function() {
  const currentPage = window.location.pathname.split('/').pop();
  const navItems = [
    { icon: 'home', label: 'الرئيسية', href: 'customer-home.html' },
    { icon: 'clipboard-list', label: 'طلباتي', href: 'my-orders.html' },
    { icon: 'shopping-cart', label: 'السلة', href: 'cart.html' },
    { icon: 'message-circle', label: 'الدعم', href: 'support.html' },
    { icon: 'user', label: 'حسابي', href: 'profile.html' }
  ];
  if (document.querySelector('.bottom-nav') || document.body.classList.contains('no-bottom-nav')) return;
  const nav = document.createElement('nav');
  nav.className = 'bottom-nav';
  nav.setAttribute('aria-label', 'التنقل الرئيسي');
  navItems.forEach(item => {
    const link = document.createElement('a');
    link.href = item.href;
    const active = currentPage === item.href;
    link.className = `bottom-nav-item ${active ? 'active' : ''}`;
    link.setAttribute('aria-current', active ? 'page' : 'false');
    link.innerHTML = `<i data-lucide="${item.icon}"></i><span>${item.label}</span>`;
    nav.appendChild(link);
  });
  document.body.appendChild(nav);
  document.body.style.paddingBottom = 'max(84px, calc(76px + env(safe-area-inset-bottom)))';
  if (typeof lucide !== 'undefined') lucide.createIcons();
})();
