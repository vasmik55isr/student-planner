// Собственное окно вопроса / подтверждения приложения.
// Стандартные confirm(), alert() и prompt() НЕ используются: в некоторых браузерах
// (и во встроенном браузере для проверки) они не показываются и сразу отвечают «Отмена».
import { $ } from './ui.js';

// Спросить пользователя. Возвращает Promise: true — нажал главную кнопку, false — «Отмена» или закрыл окно.
//   ask({ title, message, ok: 'Удалить', danger: true })
// cancel: null — окно с одной кнопкой (просто сообщение).
export function ask({ title = '', message = '', ok = 'ОК', cancel = 'Отмена', danger = false } = {}) {
  const dlg = $('#confirm-dialog');
  const okBtn = $('#confirm-ok');
  const cancelBtn = $('#confirm-cancel');

  $('#confirm-title').textContent = title;
  $('#confirm-title').hidden = !title;
  $('#confirm-text').textContent = message;
  okBtn.textContent = ok;
  okBtn.className = danger ? 'btn btn-danger-solid' : 'btn btn-primary';
  cancelBtn.textContent = cancel || '';
  cancelBtn.hidden = !cancel;

  return new Promise((resolve) => {
    okBtn.onclick = () => dlg.close('ok');
    cancelBtn.onclick = () => dlg.close('cancel');
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
    // Для опасных действий фокус на «Отмена», чтобы случайный Enter ничего не удалил
    (danger && cancel ? cancelBtn : okBtn).focus();
  });
}

// Подтверждение опасного действия (удаление и т. п.) с красной кнопкой
export const confirmDanger = (message, ok = 'Удалить', title = '') => ask({ title, message, ok, danger: true });
