import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import RegistrationHousehold, { createEmptyRegistrationHousehold, validateRegistrationHousehold, type RegistrationHouseholdValue } from '../client/src/components/RegistrationHousehold';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let latest: RegistrationHouseholdValue;
const max = '2026-11-24';
function Harness() {
  const [value, setValue] = useState(createEmptyRegistrationHousehold);
  latest = value;
  return <div className="form-page"><form><RegistrationHousehold value={value} onChange={setValue} maxBirthDate={max} /></form></div>;
}
function check(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}
function inputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (!setter) throw new Error('No se puede establecer el valor de prueba');
  act(() => { setter.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); });
}
function selectValue(element: HTMLSelectElement, value: string) {
  act(() => { element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })); });
}
function click(element: HTMLInputElement) { act(() => { element.click(); }); }

try {
  const root = createRoot(document.getElementById('root')!);
  act(() => { root.render(<Harness />); });
  const form = document.querySelector('form')!;
  const radios = [...form.querySelectorAll<HTMLInputElement>('input[type=radio]')];
  const count = form.querySelector<HTMLSelectElement>('select')!;
  check(radios.length === 2 && !form.checkValidity(), 'La elección sí/no debe ser obligatoria');
  check(latest!.secondAssociate.enabled === null && count.value === '0', 'El estado inicial debe ser null y cero hijos');
  click(radios[0]);
  check(latest!.secondAssociate.enabled === true && form.checkValidity(), 'Sí y todos los campos opcionales deben ser válidos');
  const fields = [...form.querySelectorAll<HTMLInputElement>('.registration-household__second input')];
  check(fields.length === 5 && fields.every(field => !field.required), 'Los cinco datos del segundo asociado son opcionales');
  check(window.innerWidth <= 600, 'La prueba usa un ancho móvil');
  const row = form.querySelector<HTMLElement>('.registration-household__row')!;
  check(getComputedStyle(row).display === 'grid' && getComputedStyle(row).gridTemplateColumns.split(' ').length === 1, 'Los campos se apilan en móvil');
  check(getComputedStyle(radios[0]).width === '18px', 'Los radios conservan su tamaño compacto');
  inputValue(fields[0], 'Nombre');
  inputValue(fields[1], 'Apellido');
  inputValue(fields[2], '+34 600 123 456');
  inputValue(fields[3], 'persona@example.invalid');
  inputValue(fields[4], '2000-02-29');
  check(latest!.secondAssociate.name === 'Nombre' && latest!.secondAssociate.birthDate === '2000-02-29', 'Los cambios deben notificarse al padre');
  selectValue(count, '2');
  let childDates = [...form.querySelectorAll<HTMLInputElement>('.registration-household__children input[type=date]')];
  let childNames = [...form.querySelectorAll<HTMLInputElement>('.registration-household__children input[type=text]')];
  check(childDates.length === 2 && childNames.length === 2 && childNames.every(field => !field.required && field.maxLength === 160) && latest!.children.length === 2, 'Se crean nombres y fechas opcionales');
  inputValue(childNames[0], 'Lucía'); inputValue(childNames[1], 'Mario');
  inputValue(childDates[0], '2010-01-02');
  inputValue(childDates[1], '2012-02-03');
  selectValue(count, '1');
  check(latest!.children.length === 1 && latest!.children[0].name === 'Lucía' && latest!.children[0].birthDate === '2010-01-02', 'Al reducir se conserva el primer hijo');
  selectValue(count, '2');
  check(latest!.children.length === 2 && latest!.children[1].name === '' && latest!.children[1].birthDate === '', 'Al aumentar no se recuperan datos eliminados');
  childDates = [...form.querySelectorAll<HTMLInputElement>('.registration-household__children input[type=date]')];
  check(childDates.every(field => field.min === '1000-01-01' && field.max === max), 'Los límites de fecha deben reflejar la prop');
  inputValue(childDates[1], '2026-11-25');
  check(!childDates[1].checkValidity() && !form.checkValidity(), 'La validación nativa debe rechazar una fecha futura');
  check(!!validateRegistrationHousehold(latest!, max), 'El validador de envío debe rechazar una fecha futura');
  inputValue(childDates[1], '');
  click(radios[1]);
  check(latest!.secondAssociate.enabled === false && Object.entries(latest!.secondAssociate).every(([key, val]) => key === 'enabled' || val === ''), 'No debe limpiar todos los datos ocultos');
  check(!form.querySelector('.registration-household__second') && form.checkValidity(), 'Los datos del segundo asociado deben ocultarse');
  click(radios[0]);
  check(latest!.secondAssociate.enabled === true && latest!.secondAssociate.name === '', 'Al volver a sí no se restauran datos borrados');
  const textarea = form.querySelector<HTMLTextAreaElement>('textarea')!;
  inputValue(textarea, 'Comentario de prueba');
  check(latest!.comments === 'Comentario de prueba' && textarea.maxLength === 2000, 'Los comentarios son controlados y tienen un máximo de 2000');
  check(!!textarea.getAttribute('aria-describedby') && form.textContent?.includes('No incluyas datos sensibles'), 'El aviso de privacidad está asociado');
  selectValue(count, '5');
  check(latest!.children.length === 5 && form.querySelectorAll('.registration-household__children input').length === 10, 'Se admiten cinco hijos con nombre y fecha');
  selectValue(count, '0');
  check(latest!.children.length === 0 && !form.querySelector('.registration-household__children input'), 'Cero elimina los hijos y fechas');
  check(form.checkValidity() && validateRegistrationHousehold(latest!, max) === null, 'El estado final debe ser válido');
  document.getElementById('result')!.textContent = 'OK';
} catch (error) {
  document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.message : String(error)}`;
}
