import http from 'node:http';
import { XMLParser } from 'fast-xml-parser';
import nunjucks from 'nunjucks';
import { getTallyConnection } from './config.mjs';
import { pullConfig, pullTemplates } from './generated/embedded.mjs';
import type * as m from './models.mjs';
import { utility } from './utility.mjs';

// Report definitions + XML templates are inlined at build time (see
// scripts/build-embeds.mjs) so the same code path works under node and inside
// the single compiled binary (which has no filesystem next to it).
const lstPullReport: m.ModelPullReportInfo[] =
  pullConfig.reports as m.ModelPullReportInfo[];

nunjucks.configure({
  tags: {
    blockStart: '<nunjuck>',
    blockEnd: '</nunjuck>',
    variableStart: '{{',
    variableEnd: '}}',
    commentStart: '<comment>begin</comment>',
    commentEnd: '<comment>end</comment>',
  },
});

export function reportColumnMetadata(
  reportName: string,
): m.ModelPullReportOutputFieldInfo[] | undefined {
  try {
    if (Array.isArray(lstPullReport)) {
      const objReport = lstPullReport.find((r) => r.name == reportName);
      if (objReport && Array.isArray(objReport.output.fields))
        return objReport.output.fields;
    }
    return undefined;
  } catch (err) {
    return undefined;
  }
}

export function jsonToTSV(data: any[]): string {
  if (!data || data.length == 0) return '';
  const headers = Object.keys(data[0]);
  let tsv = headers.join('\t') + '\n';
  data.forEach((row) => {
    const values = headers.map((header) => {
      let value = row[header];
      if (typeof value === 'string') {
        value = value.replace(/\t/g, ' ').replace(/\n/g, ' ');
      } else if (typeof value === 'object' && value instanceof Date) {
        value = utility.Date.format(value, 'yyyy-MM-dd');
      }
      return value;
    });
    tsv += values.join('\t') + '\n';
  });
  return tsv;
}

export function handlePull(
  targetReport: string,
  inputParams: Map<string, any>,
): Promise<m.ModelPullResponse> {
  return new Promise<m.ModelPullResponse>(async (resolve, reject) => {
    let retval: m.ModelPullResponse = {
      data: undefined,
    };
    try {
      const objReport = lstPullReport.find((p) => p.name == targetReport);

      if (objReport) {
        const lstInputs = new Map<string, any>();

        //set target company
        let targetCompany = '##SVCurrentCompany'; //default value
        const requestedCompany = inputParams.get('targetCompany');
        if (
          typeof requestedCompany === 'string' &&
          requestedCompany.trim() !== ''
        )
          targetCompany = requestedCompany.trim(); //extract from request object

        lstInputs.set('targetCompany', targetCompany); //add targetCompany as one of the params

        //populate input parameters value
        for (let i = 0; i < objReport.input.length; i++) {
          const iName = objReport.input[i].name;
          const iType = objReport.input[i].datatype;

          const _value = inputParams.get(iName);

          //check if validation is required
          if (objReport.input[i].validation_regex) {
            const strValidationRegex =
              objReport.input[i].validation_regex || '';
            const regPtrn = new RegExp(strValidationRegex, 'i');
            if (typeof _value == 'string' && !regPtrn.test(_value)) {
              retval.error =
                objReport.input[i].validation_message ||
                `Invalid value for parameter ${iName}`;
              return resolve(retval);
            }
          }

          //parse the value based on type
          if (typeof _value == 'number' && iType == 'number')
            lstInputs.set(iName, _value);
          else if (typeof _value == 'boolean' && iType == 'boolean')
            lstInputs.set(iName, _value);
          else if (
            typeof _value == 'string' &&
            iType == 'date' &&
            /^\d\d-\d\d-\d\d\d\d$/g.test(_value)
          )
            //Date in DD-MM-YYYY
            lstInputs.set(iName, utility.Date.parse(_value, 'dd-MM-yyyy'));
          else if (
            typeof _value == 'string' &&
            iType == 'date' &&
            /^\d\d\d\d-\d\d-\d\d/g.test(_value)
          )
            //ISO DateTime YYYY-MM-DDTHH:MM:SS
            lstInputs.set(
              iName,
              utility.Date.parse(_value.substring(0, 10), 'yyyy-MM-dd'),
            );
          else if (typeof _value == 'string' && iType == 'string')
            lstInputs.set(iName, _value);
          else {
            retval.error = `Parameter ${iName} not found or contains invalid value [${_value}]`;
            return resolve(retval);
          }
        }
        retval = await extractReport(objReport, lstInputs);
      } else retval.error = 'Invalid report';
    } catch (err) {
      retval.error = 'Server exception';
    } finally {
      resolve(retval);
    }
  });
}

function sendTally(
  xml: string,
  lstVariables: Map<string, any>,
): Promise<string> {
  return new Promise<string>(async (resolve, reject) => {
    try {
      // remove targetCompany from lstVariables if found with default value
      if (
        lstVariables.has('targetCompany') &&
        lstVariables.get('targetCompany') == '##SVCurrentCompany'
      ) {
        lstVariables.delete('targetCompany');
      }

      const o = new Object();

      // define properties for every keys in Map in object
      lstVariables.forEach((v, k) => {
        Object.defineProperty(o, k, { enumerable: true, value: v });
      });

      const xmlRequest = nunjucks.renderString(xml, o);
      const xmlResponse = await postTallyXML(xmlRequest);
      resolve(xmlResponse);
    } catch (err) {
      reject(err);
    }
  });
}

export function postTallyXML(xml: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    try {
      // Read the connection live (file → env → default) so a change made in the
      // control panel takes effect immediately, without restarting Claude.
      const { host: tally_host, port: tally_port } = getTallyConnection();
      const req = http.request(
        {
          hostname: tally_host,
          port: tally_port,
          path: '',
          method: 'POST',
          headers: {
            'Content-Length': Buffer.byteLength(xml, 'utf16le'),
            'Content-Type': 'text/xml;charset=utf-16',
          },
        },
        (res) => {
          let data = '';
          res
            .setEncoding('utf16le')
            .on('data', (chunk) => {
              const result = chunk.toString() || '';
              data += result;
            })
            .on('end', () => {
              resolve(data);
            })
            .on('error', (httpErr) => {
              reject(httpErr);
            });
        },
      );
      req.on('error', (reqError) => {
        if ((reqError as NodeJS.ErrnoException)?.code === 'ECONNREFUSED')
          reject(
            `Unable to connect to Tally at ${tally_host}:${tally_port}. Is Tally running with its gateway (Server) enabled on this port?`,
          );
        else reject(reqError);
      });
      req.write(xml, 'utf16le');
      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

function substituteTDLParameters(
  msg: string,
  substitutions: Map<string, any>,
): string {
  let retval = msg;
  substitutions.forEach((v, k) => {
    const regPtrn = new RegExp(`\\{${k}\\}`, 'g');
    if (typeof v === 'string')
      retval = retval.replace(regPtrn, utility.String.escapeHTML(v));
    else if (typeof v === 'number')
      retval = retval.replace(regPtrn, v.toString());
    else if (v instanceof Date)
      retval = retval.replace(regPtrn, utility.Date.format(v, 'd-MMM-yyyy'));
    else if (typeof v === 'boolean')
      retval = retval.replace(regPtrn, v ? 'Yes' : 'No');
    else;
  });
  return retval;
}

function extractReport(
  reportConfig: m.ModelPullReportInfo,
  reportInputParams: Map<string, any>,
): Promise<m.ModelPullResponse> {
  return new Promise<m.ModelPullResponse>(async (resolve, reject) => {
    const retval: m.ModelPullResponse = {
      data: undefined,
    };
    try {
      const parseString = (iStr: string): string => {
        iStr = utility.String.unescapeHTML(iStr);
        iStr = iStr.replace(/&#\d+;/g, ''); //remove unreadable characters;
        return iStr;
      };

      const parseDate = (iDate: string): Date | null => {
        if (/^\d\d\d\d-\d\d-\d\d$/g.test(iDate))
          return utility.Date.parse(iDate, 'yyyy-MM-dd');
        else if (/^\d?\d-\w\w\w-\d\d\d\d$/g.test(iDate))
          return utility.Date.parse(iDate, 'd-MMM-yyyy');
        else if (/^\d?\d-\w\w\w-\d\d$/g.test(iDate)) {
          return utility.Date.parse(iDate, 'd-MMM-yy');
        } else return null;
      };

      const parseQuantity = (iStr: string): number => {
        const regPatOutput = /^(-?\d+\.\d+|-?\d+)\s.+/g.exec(iStr);
        if (
          regPatOutput &&
          typeof regPatOutput[1] == 'string' &&
          !isNaN(parseFloat(regPatOutput[1]))
        )
          return parseFloat(regPatOutput[1]);
        else return 0;
      };

      const parseNumber = (iNum: string) => {
        if (!iNum) return 0;
        else return parseFloat(iNum.replace(/[(),]+/g, ''));
      };

      const processRows = (
        targetObjRows: any[],
        targetConfigFields: m.ModelPullReportOutputFieldInfo[],
      ): any[] => {
        const data: any[] = [];
        const rowCount = targetObjRows.length;

        //loop through rows
        for (let r = 0; r < rowCount; r++) {
          const o: any = new Object();

          //loop through each field and extract value
          for (const prop of targetConfigFields) {
            const tagName = prop.identifier;
            const datatype = prop.datatype;
            const fieldName = prop.name;

            let value: any;
            const _value = targetObjRows[r][tagName];
            if (_value) {
              if (datatype == 'array' && Array.isArray(prop.fields))
                value = processRows(targetObjRows[r][tagName], prop.fields); //recursive call to process nested array
              else if (datatype == 'number') value = parseNumber(_value);
              else if (datatype == 'date') value = parseDate(_value);
              else if (datatype == 'boolean') value = _value == '1';
              else if (datatype == 'quantity') value = parseQuantity(_value);
              else value = parseString(_value);
            }

            Object.defineProperty(o, fieldName, { enumerable: true, value });
          }

          //add row to array
          data.push(o);
        }

        return data;
      };

      let tmplXML = pullTemplates[reportConfig.name]; //load embedded XML template
      if (!tmplXML) {
        retval.error = `Report template not found: ${reportConfig.name}`;
        return resolve(retval);
      }
      tmplXML = substituteTDLParameters(tmplXML, reportInputParams); //substitute angular bracket params with values
      const respContent = await sendTally(tmplXML, reportInputParams);

      if (!respContent) {
        retval.error = 'Empty data received from Tally';
        return;
      } else if (respContent.startsWith('<EXCEPTION>')) {
        const regErr = respContent.match(/<EXCEPTION>(.+)<\/EXCEPTION>/g);
        let errorMessage = 'Unknown error';
        if (regErr && regErr[0])
          errorMessage = regErr[0].substring(11, regErr[0].length - 23);

        retval.error = errorMessage;
        return;
      }

      const xmlParser = new XMLParser({
        parseTagValue: false,
        isArray(tagName, jPath, isLeafNode, isAttribute) {
          return tagName == 'ROW' || tagName.endsWith('.LIST');
        },
      });
      const resultObj = xmlParser.parse(respContent);

      //process response based on the type of output
      if (
        reportConfig.output.datatype == 'array' &&
        reportConfig.output.fields
      ) {
        // A report with no matching rows comes back as an empty <DATA/>.
        const rows = resultObj?.['DATA']?.['ROW'];
        const data: any[] = Array.isArray(rows)
          ? processRows(rows, reportConfig.output.fields)
          : [];
        retval.data = data;
      } else {
        if (
          resultObj['DATA'] &&
          resultObj['DATA']['ROW'] &&
          !resultObj['DATA']['ROW']['VALUE']
        ) {
          const _value: string = resultObj['DATA']['ROW'][0]['VALUE'];
          if (reportConfig.output.datatype == 'number')
            retval.data = parseNumber(_value);
          else if (reportConfig.output.datatype == 'boolean')
            retval.data = _value == '1';
          else if (reportConfig.output.datatype == 'date')
            retval.data = parseDate(_value);
          else retval.data = parseString(_value);
        }
      }
    } catch (err) {
      // Surface transport/parse failures instead of returning empty data,
      // which callers would otherwise mistake for "no rows".
      if (typeof err === 'string' && err !== '') retval.error = err;
      else if (err instanceof Error && err.message) retval.error = err.message;
      else retval.error = 'Failed to fetch data from Tally';
    } finally {
      resolve(retval);
    }
  });
}
