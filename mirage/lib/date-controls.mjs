/** Convert exported .NET display tokens to the captured Moment date-picker's tokens. */
export function datePickerFormat(format, dateOnly = true) {
  return String(format || (dateOnly ? 'M/d/yyyy' : 'M/d/yyyy h:mm tt')).replace(
    /'[^']*'|yyyy|yyy|yy|dddd|ddd|dd|d|tt/g,
    (token) =>
      token.startsWith("'")
        ? '[' + token.slice(1, -1) + ']'
        : {
            yyyy: 'YYYY',
            yyy: 'YYYY',
            yy: 'YY',
            dddd: 'dddd',
            ddd: 'ddd',
            dd: 'DD',
            d: 'D',
            tt: 'A',
          }[token],
  );
}

/** Bind the actual captured native picker; no substitute DateTimePicker API is installed. */
export function clientDateControlsRuntime() {
  return String.raw`(() => {
    const convert=${datePickerFormat.toString()};
    // Bound controls are tracked in script state: the platform markup carries no local attributes.
    const ready=((window.__portalSimulation||={}).dateControlsReady||=new WeakSet());
    const pad=(number,length=2)=>String(number).padStart(length,'0');
    // A UserLocal value is stored in UTC (ending in Z). The fallback shows its browser-local wall time, so committing
    // the shown value unchanged stores the same instant. Other values are shown as stored.
    const shownValue=(value,dateOnly,userLocal)=>{
      const instant=userLocal&&/Z$/.test(value)?new Date(value):null;
      if(!instant||Number.isNaN(instant.getTime()))return value;
      const day=pad(instant.getFullYear(),4)+'-'+pad(instant.getMonth()+1)+'-'+pad(instant.getDate());
      return dateOnly?day:day+'T'+pad(instant.getHours())+':'+pad(instant.getMinutes());
    };
    // A date of the fallback box or of a page's script; a text without a time is a local day, as the picker reads it.
    const asDate=value=>new Date(typeof value==='string'&&value.length===10?value+'T00:00':value);
    /** What the bound box gets for a date that a page wrote to the change event, as the picker stores it. */
    const storedDate=(date,userLocal)=>{
      if(Number.isNaN(date.getTime()))return 'Invalid date';
      if(userLocal)return date.toISOString().replace(/\.\d{3}Z$/,'.0000000Z');
      const day=[pad(date.getFullYear(),4),pad(date.getMonth()+1),pad(date.getDate())].join('-');
      return day+'T'+[date.getHours(),date.getMinutes(),date.getSeconds()].map(number=>pad(number)).join(':')+'.0000000';
    };
    const initialize=()=>{
      const jq=window.jQuery;
      const bs5=Boolean(document.querySelector('link[href*=".BootstrapV5."]'));
      const inputs=[...document.querySelectorAll('input[data-ui="datetimepicker"]')].filter(input=>input.id&&!ready.has(input));
      // All at once: after a field whose options are refused the platform makes no further picker, also not later.
      for(const input of inputs)ready.add(input);
      for(const input of inputs){
        // crmentityformview-datetime.js: the bound box is hidden, the picker group follows it
        // with the *_datepicker_description box and the calendar button, and the label targets
        // the visible box. A read-only picker keeps no input group and hides its button.
        const symbols=name=>input.closest?.('[data-datetimepicker-'+name+'-icon]')?.getAttribute('data-datetimepicker-'+name+'-icon');
        const id=input.id,dateOnly=input.dataset.type==='date',required=Boolean(document.getElementById('RequiredFieldValidator'+id));
        // A page switches the picker of a field off with this attribute: the bound box stays as it is.
        const off=input.closest?.('[data-datetimepicker-disabled]')?.getAttribute('data-datetimepicker-disabled');
        if(off&&off!=='false'&&off!=='0')continue;
        const userLocal=input.dataset?.behavior==='UserLocal';
        const sourceFormat=name=>input.closest?.('[data-'+name+']')?.getAttribute('data-'+name);
        const dateFormat=sourceFormat('dateformat'),timeFormat=sourceFormat('timeformat'),dateTimeFormat=sourceFormat('datetimeformat');
        const format=dateOnly?convert(dateFormat,true)
          :dateTimeFormat?convert(dateTimeFormat,false):convert(dateFormat||'M/d/yyyy',true)+' '+convert(timeFormat||'h:mm tt',false);
        const calendar=typeof jq?.fn?.datetimepicker==='function'&&typeof window.moment==='function';
        // The platform's picker options. A page changes them, or keeps the picker from being made, in the init event.
        let config=calendar?fieldOptions(input,format,jq,bs5):null;
        if(calendar){
          const event=jq.Event('adx:datetimepicker:init',{element:input,config});
          jq(input).trigger(event);
          if(event.isDefaultPrevented())continue;
          config=event.config;
        }
        input.style.display='none';
        const group=document.createElement('div');
        // A read-only field loses two of the classes once its picker is made: a page that unlocks it finds a working button.
        group.className=input.readOnly&&!calendar?'datetimepicker':'input-append input-group datetimepicker';
        group.setAttribute('role','none');
        group.innerHTML='<input type="text" aria-describedby="'+id+'_description" id="'+id+'_datepicker_description" aria-labelledby="'+id+'_label" onchange="setIsDirty(this.id);" class="form-control input-text-box'+(input.readOnly?' readonly" readonly="readonly"':'"')+(required?' aria-required="true"':'')+'><span tabindex="0" role="button" title="Choose a date" class="input-group-addon'+(bs5?' btn"':'" aria-label="Choose a date"')+(input.readOnly?' style="display: none;"':'')+'><span></span></span>';
        const icon=group.querySelector('.input-group-addon > span'),dateIcon=symbols('date')||'icon-calendar fa fa-calendar';
        icon.setAttribute('data-date-icon',dateIcon);
        icon.setAttribute('data-time-icon',symbols('time')||'icon-time fa fa-clock'+(bs5?'':'-o'));
        icon.className=dateIcon+' iconBorder';
        input.insertAdjacentElement('afterend',group);
        // The calendar adapter gives a field that can be edited the keys and the focus of the platform's field script.
        if(!input.readOnly&&!input.disabled)group.__simDateTarget=input;
        const label=document.querySelector('label[for="'+CSS.escape(id)+'"]');
        if(label)label.setAttribute('for',id+'_datepicker_description');
        const display=group.querySelector('input');
        if(!calendar){
          if(input.readOnly){
            display.value=shownValue(input.value||'',dateOnly,userLocal);display.readOnly=true;display.setAttribute?.('readonly','readonly');display.classList.add('readonly');
            const button=group.querySelector('.input-group-addon');if(button)button.style.display='none';
          }else{
            display.type=dateOnly?'date':'datetime-local';display.value=shownValue(input.value||'',dateOnly,userLocal).slice(0,dateOnly?10:16);
            display.addEventListener('change',()=>{
              const value=display.value;
              let stored='',typed=null;
              if(value&&userLocal){const parts=value.split(/[-T:]/).map(Number),date=new Date(0);date.setFullYear(parts[0],parts[1]-1,parts[2]);date.setHours(parts[3]||0,parts[4]||0,0,0);stored=date.toISOString().replace(/\.\d{3}Z$/,'.0000000Z');}
              else if(value)stored=(dateOnly?value+'T00:00:00':value.length===16?value+':00':value)+'.0000000';
              if(value)typed=asDate(userLocal?stored:value);
              // As with the calendar: the bound box raises no change event, a page that cancels this one keeps the box as
              // it is, and the box gets the date that a page writes to the event.
              const change=jq?.Event?.('adx:datetimepicker:change',{element:input,date:typed&&new Date(typed)});
              if(change)jq(input).trigger?.(change);
              if(change?.isDefaultPrevented())return;
              const chosen=change?change.date:typed;
              if(!chosen)input.value='';
              else{
                const date=asDate(chosen);
                input.value=date.getTime()===typed?.getTime()?stored:storedDate(date,userLocal);
              }
            });
          }
          ((globalThis.__portalSimulation||={}).compatibility||={}).datePickerMode='browser-native-fallback';
          console.info('Browser-native date compatibility active for '+input.id+'; captured native picker dependencies are unavailable.');
          continue;
        }
        display.setAttribute('data-date-format',format);
        const control=jq(group);control.datetimepicker(config);
        const initial=userLocal?window.moment.utc(input.value):window.moment(input.value);
        if(input.value&&initial.isValid())control.data('DateTimePicker').date(initial.toDate());
        // Native readonly forms keep the formatted textbox visible. Disabling
        // the picker disables that textbox and changes the source CSS contract.
        // The platform marks the box readonly="readonly" (page scripts test the attribute) and
        // drops the input group of a read-only picker.
        if(input.readOnly){display.readOnly=true;display.setAttribute?.('readonly','readonly');display.classList.add('readonly');}
        else display.setAttribute('placeholder',format);
        if(input.disabled){display.disabled=true;display.setAttribute('disabled','disabled');display.classList.add('aspNetDisabled');}
        if(input.readOnly||input.disabled){group.classList?.remove('input-append','input-group');group.querySelector('.input-group-addon').style.display='none';continue;}
        bindField({input,display,control,config,format,userLocal,jq});
      }
    };
    /** The options that the platform's field script gives its picker. */
    const fieldOptions=(input,format,jq,bs5)=>{
      // Enter and Escape leave the focus on the button and count as released, as their keyup goes there.
      const leave=(picker,which)=>{
        const display=jq('#'+CSS.escape(input.id+'_datepicker_description'));
        display.trigger(jq.Event('keyup',{which}));
        display.parent().find('.input-group-addon').trigger('focus');
      };
      return {
        format,useCurrent:false,useStrict:true,locale:input.closest?.('[lang]')?.getAttribute('lang')??undefined,
        icons:{time:'icon-time fa fa-clock'+(bs5?'':'-o'),date:'icon-calendar fa fa-calendar',up:'icon-chevron-up fa fa-chevron-up',down:'icon-chevron-down fa fa-chevron-down'},
        keyBinds:{enter(){this.toggle();leave(this,13);},escape(){this.hide();leave(this,27);}},
        widgetPositioning:{horizontal:'auto',vertical:'bottom'},
      };
    };
    /** What a new date does: the bound box gets it and adx:datetimepicker:change, and no change event of its own. */
    const bindField=({input,display,control,config,format,userLocal,jq})=>{
      const stored=date=>{
        const moment=window.moment;
        // Arabic has its own digits; the stored value has not.
        const value=moment.locale()==='ar'?moment(date).locale('en'):moment(date);
        return userLocal?value.utc().format('YYYY-MM-DDTHH:mm:ss.0000000[Z]'):value.format('YYYY-MM-DDTHH:mm:ss.0000000');
      };
      // The format of the init event decides, also after a later format(): a part that it lacks is stored as zero.
      const has=letter=>Boolean(config.format)&&config.format.toLowerCase().includes(letter);
      control.on('dp.change',event=>{
        const date=event.date?window.moment(event.date):null;
        if(date){
          if(!has('s'))date.seconds(0);
          if(!has('h'))date.hours(0).minutes(0).seconds(0);
          control.parent().find('.date-error').remove();
        }
        const change=jq.Event('adx:datetimepicker:change',{element:input,date:date?date.toDate():null});
        jq(input).trigger(change);
        // A page that cancels the event keeps the bound box as it is.
        if(change.isDefaultPrevented())return;
        if(date)input.previousElementSibling?.setAttribute('aria-label',date.format('dddd')+' '+date.format('LL'));
        input.value=change.date?stored(change.date):'';
        display.setSelectionRange(0,display.value.length);
      });
      // Reached when the picker leaves a typed text alone, as it does without a DateFormatValidator: text that is no date
      // gives way to the last date typed.
      let last='';
      control.on('change',()=>{
        const typed=display.value.trim();
        if(typed&&window.moment(typed,format,true).isValid()){last=typed;return;}
        const date=typed&&last?window.moment(last,format,true):null;
        if(!typed)last='';
        input.value=date?stored(date):'';
        display.value=date?date.format(format):'';
      });
    };
    // The platform's crmentityformview-datetime.js equivalent re-runs this (idempotent per control).
    (window.__portalSimulation ||= {}).initializeDateControls=initialize;
    // With jQuery in its ready queue, as the platform's script: what a page binds in an earlier ready handler hears init.
    if(['interactive','complete'].includes(document.readyState))initialize();
    else if(typeof window.jQuery?.fn?.jquery==='string')window.jQuery(initialize);
    else document.addEventListener('DOMContentLoaded',initialize);
  })();`;
}
